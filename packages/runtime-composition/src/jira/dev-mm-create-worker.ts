import { createHash, randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { JiraEffectRepository, PersistentJiraRequestCreatePort } from "@awp/connector-jira-persistence-typeorm";
import { type ConnectorCommand,pilotContentHash } from "@awp/platform-core";
import { type CommandDeliveryScope, TypeOrmCommandDeliveryStore } from "@awp/platform-persistence-typeorm";

import type { RuntimeEnvironment } from "../config/environment.ts";
import { completeDevMmCreateInTransaction, failDevMmCreateInTransaction } from "../mattermost/dev-mm-create-completion.ts";
import { createDevMmCreateInvocationFence, revalidateDevMmCreateCommandEffect } from "../mattermost/dev-mm-create-effect-gate.ts";
import type { CorporateConnectorGrant } from "../pilot/connector-authority.ts";
import type { CorporateConnectorFactories } from "../pilot/connector-factories.ts";
import { devMmCreateBindingsAllowed } from "../pilot/deployment-config.ts";
import type { CorporateWorkerCommandContext } from "../pilot/worker-command-context.ts";
import { createDevMmJiraEffect } from "./dev-mm-create-effect.ts";
import { createDevMmCreatedIssueVerifier } from "./dev-mm-create-observation-http.ts";
import { resolveAndPinQaJiraCommand } from "./qa-command-materializer.ts";
import { createQaJiraPinnedRequestCreatePort } from "./qa-operational-broker.ts";

type Confirmation = Readonly<{ channelId: string; previewPostId: string; previewDigest: string; confirmationPostId: string }>;

function effectUuid(key: string): string {
  const hash = createHash("sha256").update(`jira-effect:${key}`).digest("hex").slice(0, 32).split("");
  hash[12] = "4";
  hash[16] = ((Number.parseInt(hash[16]!, 16) & 3) | 8).toString(16);
  return `${hash.slice(0, 8).join("")}-${hash.slice(8, 12).join("")}-${hash.slice(12, 16).join("")}-${hash.slice(16, 20).join("")}-${hash.slice(20).join("")}`;
}

export function createDevMmCreateWorker(input: {
  source: DataSource;
  environment: RuntimeEnvironment;
  env: NodeJS.ProcessEnv;
  grants: readonly CorporateConnectorGrant[];
  factories: CorporateConnectorFactories;
  commands: CorporateWorkerCommandContext;
  verifyConfirmation: (command: ConnectorCommand) => Promise<Confirmation | null>;
  revalidateDraft: (command: ConnectorCommand, draft: Record<string, unknown>) => Promise<boolean>;
}) {
  const deployment = input.environment.deployment;
  if (!input.source.isInitialized || input.environment.profile !== "non-local" ||
    input.environment.environmentScope !== "NON_PROD" || !deployment ||
    !devMmCreateBindingsAllowed(deployment, input.env) || typeof input.verifyConfirmation !== "function" ||
    typeof input.revalidateDraft !== "function") throw new Error("DEV_MM_CREATE_WORKER_REQUIRED");
  const delivery = new TypeOrmCommandDeliveryStore(input.source);
  const effects = new JiraEffectRepository(input.source);
  const owner = randomUUID();
  const filter = { workspaceId: deployment.workspaceId, projectIds: deployment.projectIds,
    operations: ["request.create"], mattermostCreateSource: "ONLY" as const };
  const pending: CommandDeliveryScope[] = [];
  let claiming = false;
  let processing = false;
  let recoveryCursor: string | null = null;
  const bindingFor = (command: ConnectorCommand) => {
    const grants = input.grants.filter(({ binding, integrationBindingRef }) => binding.provider === "JIRA" &&
      binding.workspaceId === command.workspaceId && binding.projectId === command.projectId &&
      pilotContentHash(integrationBindingRef) === pilotContentHash(command.bindingRef) &&
      pilotContentHash(binding.profileRef) === pilotContentHash(command.profileRef));
    if (grants.length !== 1 || grants[0]!.binding.ref.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149107")
      throw new Error("DEV_MM_CREATE_WORKER_BINDING_INVALID");
    return grants[0]!;
  };
  const failUnsent = async (scope: CommandDeliveryScope) => {
    const now = new Date();
    await delivery.failUndispatched(scope, "DEV_MM_CREATE_NOT_SENT", now, async (manager, command) =>
      await failDevMmCreateInTransaction({ manager, command, state: "NOT_SENT", now }));
  };
  return Object.freeze({
    recovery: Object.freeze({ run: async () => {
      const now = new Date();
      const rows = await input.source.query(`SELECT c.workspace_id,c.project_id,c.id AS command_id
        FROM connector_commands c JOIN command_outbox o
          ON o.workspace_id=c.workspace_id AND o.project_id=c.project_id AND o.command_id=c.id
        WHERE c.workspace_id=$1 AND c.project_id=ANY($2::uuid[]) AND c.operation='request.create'
          AND c.state='DISPATCHED' AND o.state='ACKNOWLEDGED'
          AND c.payload #>> '{metadata,source,mattermostCreateDraftId}' IS NOT NULL
          AND c.payload #>> '{metadata,recoveryPolicy}'='NONE_AMBIGUOUS'
          AND NULLIF(c.payload #>> '{metadata,executionLeaseExpiresAt}','')::timestamptz<=$3
          AND ($4::uuid IS NULL OR c.id>$4::uuid)
        ORDER BY c.id LIMIT 50`, [deployment.workspaceId, [...deployment.projectIds], now, recoveryCursor]) as
        { workspace_id: string; project_id: string; command_id: string }[];
      recoveryCursor = rows.at(-1)?.command_id ?? null;
      let recorded = 0;
      for (const row of rows) {
        try {
          await delivery.fail({ workspaceId: row.workspace_id, projectId: row.project_id, commandId: row.command_id },
            "DEV_MM_CREATE_OUTCOME_AMBIGUOUS", now, async (manager, command) =>
              await failDevMmCreateInTransaction({ manager, command, state: "AMBIGUOUS", now }));
          recorded += 1;
        } catch {
          console.log("DEV_MM_CREATE_WORKER stage=RECOVERY code=DEFERRED");
        }
      }
      return recorded;
    } }),
    dispatcher: Object.freeze({ run: async () => {
      if (claiming || processing || pending.length > 0) return 0;
      claiming = true;
      try {
        const now = new Date();
        const claims = await delivery.claim(now, new Date(now.getTime() + 15_000), 1,
          ["operational-work-item"], filter);
        for (const claim of claims) {
          const command = await delivery.acknowledgeEnqueued(claim.outbox, now, new Date(now.getTime() + 15_000));
          pending.push({ workspaceId: command.workspaceId, projectId: command.projectId, commandId: command.id });
        }
        return claims.length;
      } finally {
        claiming = false;
      }
    } }),
    commands: Object.freeze({ run: async () => {
      if (processing) return 0;
      const scope = pending.shift();
      if (!scope) return 0;
      processing = true;
      let stage: "ADMISSION" | "BINDING" | "CONFIRMATION" | "GATE" | "DISPATCH" | "EFFECT" | "READBACK" | "COMPLETION" = "ADMISSION";
      try {
        const command = await delivery.load(scope);
        if (!command) throw new Error("DEV_MM_CREATE_WORKER_COMMAND_MISSING");
        await input.commands.guard.assertCommandAllowed(command);
        stage = "BINDING";
        const grant = bindingFor(command);
        const pins = await resolveAndPinQaJiraCommand(input.source, command, input.environment);
        if (pins.connectionRef.id !== grant.binding.connectionRef.id ||
          pins.connectionRef.version !== grant.binding.connectionRef.version)
          throw new Error("DEV_MM_CREATE_WORKER_BINDING_INVALID");
        stage = "CONFIRMATION";
        const proof = await input.verifyConfirmation(command);
        if (!proof || !(await input.revalidateDraft(command, command.payload as Record<string, unknown>))) {
          await failUnsent(scope);
          return 1;
        }
        stage = "GATE";
        const gate = await revalidateDevMmCreateCommandEffect({ source: input.source, env: input.env, command });
        stage = "DISPATCH";
        const dispatched = await delivery.markDispatched(scope, gate.evaluatedAt, 120_000, gate,
          createDevMmCreateInvocationFence({ env: input.env, command, gate, verifiedConfirmation: proof }));
        if (!dispatched.executionLeaseExpiresAt) throw new Error("DEV_MM_CREATE_WORKER_LEASE_MISSING");
        stage = "EFFECT";
        await effects.ensure({ id: effectUuid(dispatched.effectIdempotencyKey), commandId: dispatched.id,
          effectId: dispatched.effectIdempotencyKey, connectionRef: pins.connectionRef, profileRef: pins.profileRef,
          operation: dispatched.capability.operation, targetHash: dispatched.targetHash, payloadHash: dispatched.payloadHash,
          marker: dispatched.effectIdempotencyKey, now: gate.evaluatedAt });
        const claim = await effects.claim(dispatched.effectIdempotencyKey, `${owner}:${dispatched.attemptCount}`,
          new Date(), dispatched.executionLeaseExpiresAt);
        const transport = input.factories.jiraTransport(grant.binding.ref.id);
        const port = new PersistentJiraRequestCreatePort(
          createQaJiraPinnedRequestCreatePort(pins, transport, command.projectId), effects, claim,
          { ambiguousOnCreateFailure: true },
        );
        const assertScope = port.assertScope;
        if (!assertScope) throw new Error("DEV_MM_CREATE_WORKER_SCOPE_INVALID");
        const create = createDevMmJiraEffect({ draftId: dispatched.source.mattermostCreateDraftId!,
          effectIdempotencyKey: dispatched.effectIdempotencyKey, port: {
            lookup: async (marker, draftId) => await port.lookup(marker, draftId),
            create: async (request) => await port.create(request),
            observe: async (id) => await port.observe(id),
            assertScope,
          },
          revalidate: async (draft) => await input.revalidateDraft(dispatched, draft),
          admit: async () => await input.commands.guard.assertCommandAllowed(dispatched) });
        const draft = dispatched.payload as Record<string, unknown>;
        const result = await input.commands.run(dispatched, async () => {
          const created = await create(draft);
          stage = "READBACK";
          const verify = createDevMmCreatedIssueVerifier({ endpoint: grant.binding.endpoint, transport });
          if (!(await verify(draft, created.issueKey))) throw new Error("DEV_MM_CREATE_WORKER_READBACK_FAILED");
          return created;
        });
        stage = "COMPLETION";
        await delivery.confirmWith(scope, result, new Date(), async (manager, current) =>
          await completeDevMmCreateInTransaction({ manager, command: current, issueKey: result.issueKey }),
        { attemptCount: dispatched.attemptCount, leaseExpiresAt: dispatched.executionLeaseExpiresAt });
        console.log("DEV_MM_CREATE_WORKER stage=COMMAND code=CONFIRMED");
        return 1;
      } catch {
        console.log(`DEV_MM_CREATE_WORKER stage=${stage} code=DEFERRED`);
        return 0;
      } finally {
        processing = false;
      }
    } }),
  });
}
