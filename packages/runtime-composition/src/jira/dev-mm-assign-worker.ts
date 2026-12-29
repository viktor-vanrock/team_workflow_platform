import type { DataSource } from "typeorm";

import { type ConnectorCommand,pilotContentHash } from "@awp/platform-core";
import {
  type CommandDeliveryScope,
  TypeOrmCommandDeliveryStore,
} from "@awp/platform-persistence-typeorm";

import type { RuntimeEnvironment } from "../config/environment.ts";
import {
  completeDevMmAssignInTransaction,
  failDevMmAssignInTransaction,
} from "../mattermost/dev-mm-assign-completion.ts";
import type { DevMmAssignSnapshot } from "../mattermost/dev-mm-assign-draft-store.ts";
import {
  createDevMmAssignInvocationFence,
  revalidateDevMmAssignEffect,
} from "../mattermost/dev-mm-assign-effect-gate.ts";
import type { CorporateConnectorGrant } from "../pilot/connector-authority.ts";
import type { CorporateConnectorFactories } from "../pilot/connector-factories.ts";
import { devMmCreateBindingsAllowed } from "../pilot/deployment-config.ts";
import type { CorporateWorkerCommandContext } from "../pilot/worker-command-context.ts";
import { createDevMmAssignHttp, createDevMmAssignmentVerifier } from "./dev-mm-assign-http.ts";
import { resolveAndPinQaJiraCommand } from "./qa-command-materializer.ts";

type Confirmation = Readonly<{
  channelId: string;
  rootId: string;
  previewPostId: string;
  previewDigest: string;
  confirmationPostId: string;
}>;

export function createDevMmAssignWorker(input: {
  source: DataSource;
  environment: RuntimeEnvironment;
  env: NodeJS.ProcessEnv;
  grants: readonly CorporateConnectorGrant[];
  factories: CorporateConnectorFactories;
  commands: CorporateWorkerCommandContext;
  verifyConfirmation: (command: ConnectorCommand) => Promise<Confirmation | null>;
  revalidateDraft: (command: ConnectorCommand, draft: DevMmAssignSnapshot) => Promise<boolean>;
}) {
  const deployment = input.environment.deployment;
  if (
    !input.source.isInitialized ||
    input.env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED !== "true" ||
    input.environment.profile !== "non-local" ||
    input.environment.environmentScope !== "NON_PROD" ||
    !deployment ||
    !devMmCreateBindingsAllowed(deployment, input.env) ||
    typeof input.verifyConfirmation !== "function" ||
    typeof input.revalidateDraft !== "function"
  )
    throw new Error("DEV_MM_ASSIGN_WORKER_REQUIRED");
  const delivery = new TypeOrmCommandDeliveryStore(input.source);
  const filter = {
    workspaceId: deployment.workspaceId,
    projectIds: deployment.projectIds,
    operations: ["request.assign"],
    mattermostAssignSource: "ONLY" as const,
  };
  const pending: CommandDeliveryScope[] = [];
  let claiming = false;
  let processing = false;
  let recoveryCursor: string | null = null;
  const bindingFor = (command: ConnectorCommand) => {
    const grants = input.grants.filter(
      ({ binding, integrationBindingRef }) =>
        binding.provider === "JIRA" &&
        binding.workspaceId === command.workspaceId &&
        binding.projectId === command.projectId &&
        pilotContentHash(integrationBindingRef) === pilotContentHash(command.bindingRef) &&
        pilotContentHash(binding.profileRef) === pilotContentHash(command.profileRef),
    );
    if (grants.length !== 1 || grants[0]!.binding.ref.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149107")
      throw new Error("DEV_MM_ASSIGN_WORKER_BINDING_INVALID");
    return grants[0]!;
  };
  const failUnsent = async (scope: CommandDeliveryScope) => {
    const now = new Date();
    await delivery.failUndispatched(
      scope,
      "DEV_MM_ASSIGN_NOT_SENT",
      now,
      async (manager, command) =>
        await failDevMmAssignInTransaction({ manager, command, state: "NOT_SENT", now }),
    );
  };
  return Object.freeze({
    recovery: Object.freeze({
      run: async () => {
        const now = new Date();
        const rows = (await input.source.query(
          `SELECT c.workspace_id,c.project_id,c.id AS command_id
        FROM connector_commands c JOIN command_outbox o
          ON o.workspace_id=c.workspace_id AND o.project_id=c.project_id AND o.command_id=c.id
        WHERE c.workspace_id=$1 AND c.project_id=ANY($2::uuid[]) AND c.operation='request.assign'
          AND c.state='DISPATCHED' AND o.state='ACKNOWLEDGED'
          AND c.payload #>> '{metadata,source,mattermostAssignDraftId}' IS NOT NULL
          AND c.payload #>> '{metadata,recoveryPolicy}'='NONE_AMBIGUOUS'
          AND NULLIF(c.payload #>> '{metadata,executionLeaseExpiresAt}','')::timestamptz<=$3
          AND ($4::uuid IS NULL OR c.id>$4::uuid)
        ORDER BY c.id LIMIT 50`,
          [deployment.workspaceId, [...deployment.projectIds], now, recoveryCursor],
        )) as { workspace_id: string; project_id: string; command_id: string }[];
        recoveryCursor = rows.at(-1)?.command_id ?? null;
        let recorded = 0;
        for (const row of rows) {
          try {
            await delivery.fail(
              {
                workspaceId: row.workspace_id,
                projectId: row.project_id,
                commandId: row.command_id,
              },
              "DEV_MM_ASSIGN_OUTCOME_AMBIGUOUS",
              now,
              async (manager, command) =>
                await failDevMmAssignInTransaction({ manager, command, state: "AMBIGUOUS", now }),
            );
            recorded += 1;
          } catch {
            console.log("DEV_MM_ASSIGN_WORKER stage=RECOVERY code=DEFERRED");
          }
        }
        return recorded;
      },
    }),
    dispatcher: Object.freeze({
      run: async () => {
        if (claiming || processing || pending.length) return 0;
        claiming = true;
        try {
          const now = new Date();
          const claims = await delivery.claim(
            now,
            new Date(now.getTime() + 15_000),
            1,
            ["operational-work-item"],
            filter,
          );
          for (const claim of claims) {
            const command = await delivery.acknowledgeEnqueued(
              claim.outbox,
              now,
              new Date(now.getTime() + 15_000),
            );
            pending.push({
              workspaceId: command.workspaceId,
              projectId: command.projectId,
              commandId: command.id,
            });
          }
          return claims.length;
        } finally {
          claiming = false;
        }
      },
    }),
    commands: Object.freeze({
      run: async () => {
        if (processing) return 0;
        const scope = pending.shift();
        if (!scope) return 0;
        processing = true;
        let stage = "ADMISSION";
        try {
          const command = await delivery.load(scope);
          if (!command) throw new Error("DEV_MM_ASSIGN_WORKER_COMMAND_MISSING");
          await input.commands.guard.assertCommandAllowed(command);
          stage = "BINDING";
          const grant = bindingFor(command);
          const pins = await resolveAndPinQaJiraCommand(input.source, command, input.environment);
          if (pins.connectionRef.id !== grant.binding.connectionRef.id ||
            pins.connectionRef.version !== grant.binding.connectionRef.version)
            throw new Error("DEV_MM_ASSIGN_WORKER_BINDING_INVALID");
          stage = "CONFIRMATION";
          const proof = await input.verifyConfirmation(command);
          const draft = command.payload as DevMmAssignSnapshot;
          if (!proof || !(await input.revalidateDraft(command, draft))) {
            await failUnsent(scope);
            return 1;
          }
          stage = "GATE";
          const gate = await revalidateDevMmAssignEffect({
            source: input.source,
            env: input.env,
            command,
          });
          stage = "DISPATCH";
          const dispatched = await delivery.markDispatched(
            scope,
            gate.evaluatedAt,
            120_000,
            gate,
            createDevMmAssignInvocationFence({ env: input.env, command, gate, proof }),
          );
          if (!dispatched.executionLeaseExpiresAt)
            throw new Error("DEV_MM_ASSIGN_WORKER_LEASE_MISSING");
          stage = "EFFECT";
          const transport = input.factories.jiraTransport(grant.binding.ref.id);
          const assign = createDevMmAssignHttp({ endpoint: grant.binding.endpoint, transport });
          const verify = createDevMmAssignmentVerifier({
            endpoint: grant.binding.endpoint,
            transport,
          });
          const request = { issueKey: draft.issueKey, login: draft.nextAssignee };
          const result = await input.commands.run(dispatched, async () => {
            if (!(await input.revalidateDraft(dispatched, draft)))
              throw new Error("DEV_MM_ASSIGN_WORKER_DRAFT_CHANGED");
            await input.commands.guard.assertCommandAllowed(dispatched);
            if ((await assign(request)) !== "ACCEPTED")
              throw new Error("DEV_MM_ASSIGN_WORKER_OUTCOME_UNKNOWN");
            stage = "READBACK";
            if (!(await verify(request))) throw new Error("DEV_MM_ASSIGN_WORKER_READBACK_FAILED");
            return { issueKey: request.issueKey, assignee: request.login };
          });
          stage = "COMPLETION";
          await delivery.confirmWith(
            scope,
            result,
            new Date(),
            async (manager, current) =>
              await completeDevMmAssignInTransaction({
                manager,
                command: current,
                observedAssignee: result.assignee,
              }),
            {
              attemptCount: dispatched.attemptCount,
              leaseExpiresAt: dispatched.executionLeaseExpiresAt,
            },
          );
          console.log("DEV_MM_ASSIGN_WORKER stage=COMMAND code=CONFIRMED");
          return 1;
        } catch (error) {
          const detail = error instanceof Error && /^DEV_MM_ASSIGN_WORKER_[A-Z_]{1,70}$/u.test(error.message)
            ? error.message : "OTHER";
          console.log(`DEV_MM_ASSIGN_WORKER stage=${stage} code=DEFERRED detail=${detail}`);
          return 0;
        } finally {
          processing = false;
        }
      },
    }),
  });
}
