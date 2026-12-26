import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";
import { expect } from "vitest";

import type { DevMmAgentModel } from "../../packages/runtime-composition/src/hermes/dev-mm-agent.ts";
import {
  CorporateWorkerCommandContext,
  createCorporateStartupComposition,
  createCorporateVaultConnectorFactories,
  createPilotNonLocalComposition,
  createStoredPilotCommandEffectGuard,
  createWorkerPilotTransactionalAdmission,
  type DeploymentPolicy,
  generateDevCorporateVaultConfig,
  loadDevMmJiraCreateRefs,
  loadEnvironment,
  type OutboundNetworkPolicy,
  parseCorporateVaultConfig,
  PilotCommandEffectGuard,
  PilotEffectGuard,
  PinnedNetworkTransport,
  publishDevWorkerFence,
  PublishedDeploymentReferences,
  PublishedPilotFence,
  TypeOrmProjectEffectGuard,
} from "../../packages/runtime-composition/src/index.ts";
import { createDevMmCreateWorker } from "../../packages/runtime-composition/src/jira/dev-mm-create-worker.ts";
import { devMattermostBotUserId } from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { processDevMmCreateConfirmation } from "../../packages/runtime-composition/src/mattermost/dev-mm-create-confirmation-flow.ts";
import { createDevMmCreateDirectContext } from "../../packages/runtime-composition/src/mattermost/dev-mm-create-direct-context.ts";
import { prepareDevMmCreatePresentation } from "../../packages/runtime-composition/src/mattermost/dev-mm-create-presentation.ts";
import { createDevMmCreateWorkerSupport } from "../../packages/runtime-composition/src/mattermost/dev-mm-create-worker-support.ts";
import { devMmPollConnectionId, devMmPollProviderNamespace } from "../../packages/runtime-composition/src/mattermost/dev-mm-poll-policy.ts";
import { devPilotPrincipalId } from "../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts";
import { startDevMmCreatePollJourney } from "./008-dev-mm-create-poll.ts";

export async function exerciseDevMmCreateJourney(input: {
  source: DataSource;
  deployment: DeploymentPolicy;
  env: NodeJS.ProcessEnv;
  createCalls: () => Promise<number>;
  outcome: "CREATED" | "AMBIGUOUS" | "REVOKED";
  poll?: boolean;
}) {
  const { source, deployment, env } = input;
  const policyValidation = { component: "worker" as const, env };
  const environment = loadEnvironment({ ...env, AWP_DEPLOYMENT_CONFIG: JSON.stringify(deployment) }, policyValidation);
  const approved = await new PublishedDeploymentReferences(source, deployment, 5000, policyValidation)
    .load(deployment, AbortSignal.timeout(5000));
  const publication = approved.publications.find((item) => item.kind === "NETWORK_POLICY")!;
  const network = new PinnedNetworkTransport({ ...publication.document, ref: publication.ref } as unknown as OutboundNetworkPolicy);
  const config = parseCorporateVaultConfig(
    await generateDevCorporateVaultConfig(source, deployment, env, "worker"), environment,
    approved.publications, policyValidation,
  );
  let liveGuard: PilotCommandEffectGuard | undefined;
  class DeferredGuard extends PilotCommandEffectGuard {
    override async assertCommandAllowed(command: Parameters<PilotCommandEffectGuard["assertCommandAllowed"]>[0]) {
      if (!liveGuard) throw new Error("TEST_MM_GUARD_UNINITIALIZED");
      await liveGuard.assertCommandAllowed(command);
    }
  }
  const deferred = new DeferredGuard(new PilotEffectGuard(new TypeOrmProjectEffectGuard(source),
    new PublishedPilotFence(source, deployment.workspaceId, deployment.projectIds, "qa.request.confirm", policyValidation),
    "uninitialized"), async () => undefined);
  const commands = new CorporateWorkerCommandContext(source, deferred);
  const connectors = createCorporateVaultConnectorFactories(source, network, config, commands, policyValidation);
  const runtime = createPilotNonLocalComposition(environment, source, {
    ...createCorporateStartupComposition({ environment, network, connectors, imageDigest: deployment.imageDigest,
      policyValidation }), component: "worker",
  });
  let poll: Awaited<ReturnType<typeof startDevMmCreatePollJourney>> | undefined;
  try {
    await runtime.deployment.start();
    await publishDevWorkerFence(source, runtime.deployment, env);
    const fences = new PublishedPilotFence(source, deployment.workspaceId, deployment.projectIds, "qa.request.confirm", policyValidation);
    const guard = new PilotEffectGuard(new TypeOrmProjectEffectGuard(source), fences,
      runtime.deployment.instanceId, Date.now, runtime.deployment);
    liveGuard = createStoredPilotCommandEffectGuard(source, guard);
    const admission = createWorkerPilotTransactionalAdmission(source, fences, guard);
    const grant = config.connectors.find(({ grant }) => grant.binding.ref.id.endsWith("9107"))!.grant;
    const refs = await loadDevMmJiraCreateRefs({ source, deployment, env, component: "worker",
      qaConnectionRef: grant.binding.connectionRef });
    const authorId = "a".repeat(26);
    const channelId = "b".repeat(26);
    await source.query(`INSERT INTO external_principal_bindings
      (id,workspace_id,connection_header_id,provider_namespace,external_principal_kind,external_principal_id,
       principal_id,state,verification_method,verification_evidence_hash,verified_by,verified_at,created_at,updated_at)
      VALUES($1,$2,$3,$4,'EXTERNAL_HUMAN',$5,$6,'VERIFIED','OPERATOR_CONFIRMED',$7,$6,
        clock_timestamp(),clock_timestamp(),clock_timestamp())`,
    [randomUUID(), deployment.workspaceId, devMmPollConnectionId, devMmPollProviderNamespace, authorId,
      devPilotPrincipalId, `sha256:${"a".repeat(64)}`]);
    await source.query(`INSERT INTO platform_user_profiles(principal_id,display_name,username)
      VALUES($1,'Mattermost Test Assignee','mm-test-assignee') ON CONFLICT(principal_id)
      DO UPDATE SET display_name=EXCLUDED.display_name,username=EXCLUDED.username`, [devPilotPrincipalId]);
    await source.query(`INSERT INTO external_principal_bindings
      (id,workspace_id,connection_header_id,provider_namespace,external_principal_kind,external_principal_id,
       principal_id,state,verification_method,verification_evidence_hash,verified_by,verified_at,created_at,updated_at)
      VALUES($1,$2,$3,'jira.local','EXTERNAL_HUMAN','mm-test-assignee',$4,'VERIFIED','OPERATOR_CONFIRMED',$5,$4,
        clock_timestamp(),clock_timestamp(),clock_timestamp())`,
    [randomUUID(), deployment.workspaceId, refs.connectionRef.id, devPilotPrincipalId, `sha256:${"b".repeat(64)}`]);
    for (const table of ["role_assignments", "project_entitlements"]) {
      await source.query(`UPDATE ${table} SET permissions=permissions || '["work-item.create","work-item.read"]'::jsonb
        WHERE workspace_id=$1 AND project_id=$2 AND principal_id=$3 AND effect='ALLOW'`,
      [deployment.workspaceId, deployment.projectIds[0], devPilotPrincipalId]);
    }
    const posts: Record<string, unknown>[] = [];
    const fetchPage = async () => ({ order: posts.map((post) => post.id),
      posts: Object.fromEntries(posts.map((post) => [String(post.id), post])) });
    const model: DevMmAgentModel = async () => ({ toolCalls: [{ id: "confirm", name: "confirm_task_creation_intent", arguments: {} }] });
    const shared = { source, env, deployment, connectionId: refs.connectionRef.id, ...refs,
      endpoint: grant.binding.endpoint, transport: runtime.connectors.jiraTransport(grant.binding.ref.id), model };
    let prepared: { draftId: string };
    if (input.poll) {
      const mapping = config.connectors.find(({ grant }) => grant.binding.provider === "MATTERMOST")!
        .credentials[0]!.credential.mapping;
      poll = await startDevMmCreatePollJourney({ creation: { ...shared, authorId, principalId: devPilotPrincipalId,
        channelId, admission }, mapping, createCalls: input.createCalls });
      shared.model = poll.model;
      prepared = { draftId: poll.draftId };
    } else {
    const context = createDevMmCreateDirectContext({ ...shared, authorId, principalId: devPilotPrincipalId,
      channelId, fetchPage, admission, renew: async () => { runtime.deployment.keepAlive(); } });
    await context.runtime.proposal.skill.execute({ summary: "Mattermost integration task",
      description: "Created only in the local Jira fixture after explicit confirmation", assigneeQuery: "mm-test-assignee" });
    const draft = context.runtime.proposal.proposal()!;
    const presentation = await prepareDevMmCreatePresentation({ draft, channelId, sourcePostId: "c".repeat(26),
      expiresAt: new Date(Date.now() + 60_000), revalidate: context.runtime.revalidate, store: context.store });
    prepared = presentation;
    expect(presentation.text).toContain("Mattermost integration task");
    expect(presentation.text).toContain("Mattermost Test Assignee");
    expect(await input.createCalls()).toBe(0);
    const post = (id: string, userId: string, message: string) => ({ id, user_id: userId, channel_id: channelId,
      message, root_id: "", type: "", edit_at: 0, delete_at: 0 });
    posts.push(post("d".repeat(26), devMattermostBotUserId, presentation.text));
    await presentation.onDeliveredPost({ channelId, postId: "d".repeat(26), text: presentation.text });
    posts.unshift(post("e".repeat(26), authorId, "Подтверждаю создание этой задачи"));
    expect(await processDevMmCreateConfirmation({ channelId, authorId, postId: "e".repeat(26), fetchPage,
      store: context.store, enqueue: context.enqueue })).toEqual({ state: "QUEUED" });
    }
    expect(await input.createCalls()).toBe(0);
    expect(await source.query("SELECT state FROM dev_mm_create_drafts WHERE id=$1", [prepared.draftId]))
      .toEqual([{ state: "CONFIRMED" }]);
    const support = createDevMmCreateWorkerSupport({ ...shared, providerNamespace: "jira.local",
      open: poll?.open ?? (async () => ({ page: fetchPage, close: () => {} })) });
    const worker = createDevMmCreateWorker({ source, environment, env, commands, factories: runtime.connectors,
      grants: config.connectors.map(({ grant }) => grant), ...support });
    const secondWorker = createDevMmCreateWorker({ source, environment, env, commands, factories: runtime.connectors,
      grants: config.connectors.map(({ grant }) => grant), ...support });
    if (input.outcome === "REVOKED") {
      await source.query(`UPDATE project_entitlements SET effect='DENY'
        WHERE workspace_id=$1 AND project_id=$2 AND principal_id=$3`,
      [deployment.workspaceId, deployment.projectIds[0], devPilotPrincipalId]);
    }
    const dispatches = await Promise.all([worker.dispatcher.run(), secondWorker.dispatcher.run()]);
    expect(dispatches.reduce((sum, count) => sum + count, 0)).toBe(1);
    const results = await Promise.all([worker.commands.run(), secondWorker.commands.run()]);
    if (input.outcome === "REVOKED") {
      expect(results).toEqual([0, 0]);
      expect(await input.createCalls()).toBe(0);
      expect(await source.query("SELECT state FROM dev_mm_create_drafts WHERE id=$1", [prepared.draftId]))
        .toEqual([{ state: "CONFIRMED" }]);
      return;
    }
    expect(await input.createCalls()).toBe(1);
    if (input.outcome === "AMBIGUOUS") {
      expect(results).toEqual([0, 0]);
      await source.query(`UPDATE connector_commands SET payload=jsonb_set(payload,
        '{metadata,executionLeaseExpiresAt}',to_jsonb((clock_timestamp()-interval '1 second')::text))
        WHERE payload #>> '{metadata,source,mattermostCreateDraftId}'=$1`, [prepared.draftId]);
      expect(await worker.recovery.run()).toBe(1);
      expect(await source.query("SELECT state FROM dev_mm_create_drafts WHERE id=$1", [prepared.draftId]))
        .toEqual([{ state: "AMBIGUOUS" }]);
      const restarted = createDevMmCreateWorker({ source, environment, env, commands, factories: runtime.connectors,
        grants: config.connectors.map(({ grant }) => grant), ...support });
      expect(await restarted.dispatcher.run()).toBe(0);
      expect(await restarted.commands.run()).toBe(0);
      expect(await input.createCalls()).toBe(1);
      return;
    }
    expect(results.reduce<number>((sum, count) => sum + count, 0)).toBe(1);
    const completed = await source.query("SELECT state,jira_issue_key FROM dev_mm_create_drafts WHERE id=$1",
      [prepared.draftId]) as { state: string; jira_issue_key: string }[];
    expect(completed).toHaveLength(1);
    expect(completed[0]!.state).toBe("CREATED");
    expect(completed[0]!.jira_issue_key).toMatch(/^RNDB2C-[1-9][0-9]*$/u);
    expect(await source.query(`SELECT c.state FROM connector_commands c JOIN pilot_command_admissions a
      ON a.command_id=c.id WHERE c.payload #>> '{metadata,source,mattermostCreateDraftId}'=$1`, [prepared.draftId]))
      .toEqual([{ state: "CONFIRMED" }]);
    expect(await worker.dispatcher.run()).toBe(0);
    expect(await worker.commands.run()).toBe(0);
    expect(await input.createCalls()).toBe(1);
    if (poll) await poll.verifyResult(completed[0]!.jira_issue_key);
  } finally {
    await poll?.close();
    await runtime.deployment.stop();
  }
}
