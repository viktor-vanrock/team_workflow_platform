import type { DataSource } from "typeorm";

import {
  closeDispatcherOnlyWorkerContribution,
  closeReconciliationWorkerContribution,
  closeWorkerLoopContribution,
  type CorporateConnectorFactories,
  type CorporateConnectorGrant,
  type CorporateConnectorRequestAuthority,
  type CorporateWorkerCommandContext,
  createArtifactRetentionMaintenanceWorker,
  createCapabilityProbeMaintenanceWorker,
  createCorporateGitLabAuthoritativeReadHandler,
  createCorporateGitLabAutomationWorkerAuthority,
  createCorporateGitLabResultAuthority,
  createCorporateGitLabResultWorker,
  createCorporateGitLabTerminalCandidateScanner,
  createCorporateJiraAuthoritativeReadHandler,
  createCorporateJiraAuthoritativeReadWorker,
  createCorporateJiraBoundRefreshScheduler,
  createCorporateJiraCreateObservationAuthority,
  createCorporateMattermostTemplateAuthority,
  createCorporateMattermostWorkerSteps,
  createCorporateOnboardingEventWorker,
  createCorporateProbeAuthorization,
  createCorporateProbeObserver,
  createCorporateProjectRecoveryWorker,
  createCorporateQaConfirmationNotificationAuthority,
  createCorporateQaNotificationProducer,
  createFeature005AutomationEventWorkerStep,
  createGitLabAutomationWorkerSteps,
  createGitLabReconciliationWorkerSteps,
  createQaJiraCorporateWorkerSteps,
  createQueueFoundationWorkerContribution,
  createQueueFoundationWorkerRuntime,
  createRequestedCapabilityProbeWorker,
  createTypeOrmGitLabAutomationResultSyncConsumer,
  createWorkerRetryAdmission,
  devJiraOnlyWorker,
  devMattermostEnabled,
  devQaProjectId,
  devQaWorkspaceId,
  type Feature005AutomationEventPublisher,
  feature005AutomationEventTypes,
  pilotNonLocalWorkerKeys,
  type RequestedProbeRejectionCode,
  type RuntimeEnvironment,
} from "@awp/runtime-composition";

import type { NamedWorkerLoopContribution } from "./app.module.ts";
import { createDevJiraMaintenance } from "./dev-jira-maintenance.ts";

export function logDevProbeResults(
  observations: readonly {
    workspaceId: string;
    projectId: string;
    operation: string;
    status: string;
  }[],
  env: NodeJS.ProcessEnv,
): void {
  if (env.AWP_ENVIRONMENT !== "NON_PROD" || env.AWP_SUPERADMIN_ENVIRONMENT !== "dev") return;
  for (const observation of observations) {
    if (
      observation.workspaceId === devQaWorkspaceId &&
      observation.projectId === devQaProjectId &&
      (observation.operation === "request.create" || observation.operation === "request.read") &&
      (observation.status === "AVAILABLE" ||
        observation.status === "DEGRADED" ||
        observation.status === "UNAVAILABLE")
    )
      console.log(`DEV_JIRA_PROBE operation=${observation.operation} status=${observation.status}`);
  }
}

export function logDevProbeRejection(
  scope: { workspaceId: string; projectId: string },
  code: RequestedProbeRejectionCode,
  env: NodeJS.ProcessEnv,
): void {
  if (
    env.AWP_ENVIRONMENT === "NON_PROD" &&
    env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
    scope.workspaceId === devQaWorkspaceId &&
    scope.projectId === devQaProjectId &&
    [
      "REQUEST_INVALID",
      "INITIATOR_DENIED",
      "REPORT_INVALID",
      "TARGET_INVALID",
      "BINDING_INVALID",
      "CONFIGURATION_INVALID",
      "PROVIDER_AUTHORITY_DENIED",
      "PROVIDER_DEADLINE",
      "PROVIDER_FAILED",
      "PROVIDER_UNAVAILABLE",
    ].includes(code)
  )
    console.log(`DEV_JIRA_PROBE_REJECTED code=${code}`);
}

export function createDevAmbiguousJiraEffectReporter(
  source: DataSource,
  scope: Readonly<{ workspaceId: string; projectId: string }>,
): () => Promise<void> {
  const lastReported = new Map<string, number>();
  return async () => {
    const rows = (await source.query(
      `SELECT e.id AS effect_id, e.state, c.payload #>> '{metadata,source,intakeDraftId}' AS draft_id
       FROM jira_effect_reconciliations e JOIN connector_commands c ON c.id=e.command_id
      WHERE c.workspace_id=$1 AND c.project_id=$2 AND c.operation='request.create'
        AND (e.state='AMBIGUOUS' OR (e.state='EFFECT_IN_PROGRESS'
          AND e.invocation_started_at IS NOT NULL AND e.lease_until<=clock_timestamp()))
      ORDER BY e.id`,
      [scope.workspaceId, scope.projectId],
    )) as { effect_id: string; draft_id: string; state: string }[];
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
    const now = Date.now();
    for (const [effectId, previous] of lastReported)
      if (now - previous >= 300_000) lastReported.delete(effectId);
    for (const row of rows) {
      if (!uuid.test(row.effect_id) || !uuid.test(row.draft_id)) continue;
      const previous = lastReported.get(row.effect_id);
      if (previous !== undefined && now - previous < 300_000) continue;
      if (row.state === "AMBIGUOUS")
        console.error(
          `code=JIRA_EFFECT_AMBIGUOUS draftSuffix=${row.draft_id.slice(-8).toLowerCase()}`,
        );
      else if (row.state === "EFFECT_IN_PROGRESS")
        console.error(
          `code=JIRA_EFFECT_MANUAL_REVIEW_REQUIRED draftSuffix=${row.draft_id.slice(-8).toLowerCase()}`,
        );
      else continue;
      lastReported.set(row.effect_id, now);
    }
  };
}

/** Every external authority is supplied explicitly; local adapters cannot be selected here. */
export interface CorporateWorkerPorts {
  readonly gitlabEventPublisher?: Feature005AutomationEventPublisher;
}

/** Keep events durable until a real publisher is configured; this step never acknowledges them. */
export function createDeferredGitLabEventsStep(
  source: DataSource,
  scope: Readonly<{ workspaceId: string; projectIds: readonly string[] }>,
) {
  return {
    async run() {
      const rows = (await source.query(
        `SELECT count(*)::integer AS pending FROM event_outbox
         WHERE state='READY' AND event_type=ANY($1::text[])
           AND workspace_id=$2 AND project_id=ANY($3::uuid[])`,
        [[...feature005AutomationEventTypes], scope.workspaceId, [...scope.projectIds]],
      )) as readonly { pending: string | number }[];
      return { deferred: Number(rows[0]?.pending ?? 0) };
    },
  };
}

export function createCorporateWorkerContributions(
  input: Readonly<{
    source: DataSource;
    environment: RuntimeEnvironment;
    grants: readonly CorporateConnectorGrant[];
    factories: CorporateConnectorFactories;
    commands: CorporateWorkerCommandContext;
    connectorAuthority: CorporateConnectorRequestAuthority;
    fences: Parameters<typeof createWorkerRetryAdmission>[1];
    effectGuard: Parameters<typeof createWorkerRetryAdmission>[2];
    allowValidatedIncomplete?: boolean;
    ports?: CorporateWorkerPorts;
  }>,
): readonly NamedWorkerLoopContribution[] {
  const deployment = input.environment.deployment;
  if (
    !input.source.isInitialized ||
    input.environment.profile !== "non-local" ||
    input.environment.environmentScope !== "NON_PROD" ||
    !deployment ||
    !deployment.workspaceId ||
    !deployment.projectIds?.length ||
    typeof input.commands?.guard?.assertCommandAllowed !== "function" ||
    typeof input.connectorAuthority?.authorize !== "function" ||
    typeof input.fences?.current !== "function" ||
    typeof input.effectGuard?.assertEffectsAllowed !== "function" ||
    (input.ports?.gitlabEventPublisher !== undefined &&
      typeof input.ports.gitlabEventPublisher.publish !== "function")
  )
    throw new Error("CORPORATE_WORKER_PORTS_REQUIRED");
  const jira = createQaJiraCorporateWorkerSteps({
    ...input,
    createObservation: createCorporateJiraCreateObservationAuthority(input),
  });
  if (devJiraOnlyWorker({ component: "worker", env: process.env })) {
    const devJiraRefreshEnabled = process.env.AWP_DEV_JIRA_STATUS_REFRESH_ENABLED === "true";
    const jiraRead = devJiraRefreshEnabled
      ? createCorporateJiraAuthoritativeReadWorker({
          ...input,
          handler: createCorporateJiraAuthoritativeReadHandler(input),
        })
      : undefined;
    const jiraRefresh = devJiraRefreshEnabled
      ? createCorporateJiraBoundRefreshScheduler({ ...input, devDcRefreshEnv: process.env })
      : undefined;
    const authorize = createCorporateProbeAuthorization({
      environment: input.environment,
      grants: input.grants,
      authority: input.connectorAuthority,
    });
    const observe = createCorporateProbeObserver(input);
    const probes = createRequestedCapabilityProbeWorker(input.source, {
      authorize,
      observe,
      deadlineMs: 5_000,
      validForMs: 120_000,
      devDemoEnvironment: {
        AWP_ENVIRONMENT: process.env.AWP_ENVIRONMENT,
        AWP_SUPERADMIN_ENVIRONMENT: process.env.AWP_SUPERADMIN_ENVIRONMENT,
      },
      deploymentScope: deployment,
      onCompleted: (observations) => logDevProbeResults(observations, process.env),
      onRejected: (scope, code) => logDevProbeRejection(scope, code, process.env),
    });
    const maintenance = createDevJiraMaintenance({
      source: input.source,
      env: process.env,
      scope: deployment,
      authorize,
      observe,
    });
    const reportAmbiguous = createDevAmbiguousJiraEffectReporter(input.source, {
      workspaceId: deployment.workspaceId,
      projectId: deployment.projectIds[0]!,
    });
    const contributions: NamedWorkerLoopContribution[] = [
      closeWorkerLoopContribution("qa-jira", {
        ...jira,
        ...(jiraRead && jiraRefresh ? {
          recovery: { run: async () => ({
            commands: await jira.recovery.run(),
            reads: await jiraRead.recover(),
            scheduled: await jiraRefresh.run(),
          }) },
        } : {}),
        commands: {
          run: async () => {
            try {
              return jiraRead
                ? { reads: await jiraRead.run(), commands: await jira.commands.run() }
                : await jira.commands.run();
            } finally {
              await reportAmbiguous();
            }
          },
        },
      }),
      closeDispatcherOnlyWorkerContribution("project-onboarding-probes", {
        run: async () => {
          try {
            return await probes.run();
          } finally {
            await maintenance.run();
          }
        },
      }),
    ];
    const mattermostLoopEnabled =
      deployment.projectIds.length === 1 &&
      deployment.connectorBindings?.some(({ provider }) => provider === "mattermost") &&
      devMattermostEnabled(process.env, {
        workspaceId: deployment.workspaceId,
        projectId: deployment.projectIds[0]!,
      });
    if (
      process.env.AWP_ENVIRONMENT === "NON_PROD" &&
      process.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
      !mattermostLoopEnabled
    ) {
      const reason =
        process.env.AWP_DEV_MATTERMOST_ENABLED !== "true"
          ? "FLAG_DISABLED"
          : deployment.projectIds.length !== 1 ||
              deployment.workspaceId !== devQaWorkspaceId ||
              deployment.projectIds[0] !== devQaProjectId
            ? "SCOPE_DENIED"
            : "MM_BINDING_MISSING";
      console.log(`DEV_MM_NOTIFY_LOOP state=DISABLED code=${reason}`);
    }
    if (mattermostLoopEnabled) {
      const mattermost = createCorporateMattermostWorkerSteps({
        ...input,
        env: process.env,
        authority: createCorporateQaConfirmationNotificationAuthority(
          input.source,
          input.environment,
          process.env,
        ),
        templates: createCorporateMattermostTemplateAuthority(input.source, process.env),
      });
      const producer = createCorporateQaNotificationProducer({
        ...input,
        env: process.env,
        guard: input.commands.guard,
      });
      contributions.push(
        closeWorkerLoopContribution("mattermost", {
          recovery: mattermost.recovery,
          dispatcher: {
            run: async () => {
              try {
                await producer.run();
              } catch {
                console.error("CORPORATE_NOTIFICATION_PROJECTION_DEFERRED");
              }
              return await mattermost.dispatcher.run();
            },
          },
          commands: mattermost.commands,
        }),
      );
    }
    return Object.freeze(contributions);
  }
  const jiraRead = createCorporateJiraAuthoritativeReadWorker({
    ...input,
    handler: createCorporateJiraAuthoritativeReadHandler(input),
  });
  const jiraRefresh = createCorporateJiraBoundRefreshScheduler(input);
  const probeOptions = {
    authorize: createCorporateProbeAuthorization({
      environment: input.environment,
      grants: input.grants,
      authority: input.connectorAuthority,
    }),
    observe: createCorporateProbeObserver(input),
    deadlineMs: 5_000,
    validForMs: 120_000,
    deploymentScope: deployment,
    onCompleted: (observations: Parameters<typeof logDevProbeResults>[0]) =>
      logDevProbeResults(observations, process.env),
    onRejected: (
      scope: Parameters<typeof logDevProbeRejection>[0],
      code: RequestedProbeRejectionCode,
    ) => logDevProbeRejection(scope, code, process.env),
  };
  const requestedProbes = createRequestedCapabilityProbeWorker(input.source, probeOptions);
  const maintenanceProbes = createCapabilityProbeMaintenanceWorker(input.source, {
    ...probeOptions,
    refreshAfterMs: 60_000,
  });
  const gitlab = createGitLabAutomationWorkerSteps(
    input.source,
    createCorporateGitLabAutomationWorkerAuthority(input),
    undefined,
    input.commands.guard,
    true,
    { workspaceId: deployment.workspaceId, projectIds: deployment.projectIds },
  );
  const reconciliation = createGitLabReconciliationWorkerSteps(
    input.source,
    createCorporateGitLabAuthoritativeReadHandler(input),
    undefined,
    deployment,
  );
  const gitlabResults = createCorporateGitLabResultWorker({
    environment: input.environment,
    deadlineMs: 60_000,
    scanner: createCorporateGitLabTerminalCandidateScanner(input.source, input.environment),
    authority: createCorporateGitLabResultAuthority({ ...input, guard: input.commands.guard }),
    consumer: createTypeOrmGitLabAutomationResultSyncConsumer(
      input.source,
      undefined,
      createWorkerRetryAdmission(input.source, input.fences, input.effectGuard),
    ),
  });
  const mattermost = createCorporateMattermostWorkerSteps({
    ...input,
    authority: createCorporateQaConfirmationNotificationAuthority(input.source, input.environment),
    templates: createCorporateMattermostTemplateAuthority(input.source),
  });
  const producer = createCorporateQaNotificationProducer({ ...input, guard: input.commands.guard });
  const result = Object.freeze([
    closeWorkerLoopContribution("qa-jira", {
      recovery: {
        run: async () => ({
          commands: await jira.recovery.run(),
          reads: await jiraRead.recover(),
          scheduled: await jiraRefresh.run(),
        }),
      },
      dispatcher: jira.dispatcher,
      commands: {
        run: async () => ({ reads: await jiraRead.run(), commands: await jira.commands.run() }),
      },
    }),
    closeWorkerLoopContribution("mattermost", {
      recovery: mattermost.recovery,
      dispatcher: {
        run: async () => {
          try {
            await producer.run();
          } catch {
            console.error("CORPORATE_NOTIFICATION_PROJECTION_DEFERRED");
          }
          return await mattermost.dispatcher.run();
        },
      },
      commands: mattermost.commands,
    }),
    createQueueFoundationWorkerContribution(
      createQueueFoundationWorkerRuntime(input.source, deployment),
    ),
    closeDispatcherOnlyWorkerContribution(
      "artifact-retention",
      createArtifactRetentionMaintenanceWorker(input.source, undefined, deployment),
    ),
    closeDispatcherOnlyWorkerContribution(
      "project-onboarding-events",
      createCorporateOnboardingEventWorker(input.source, deployment),
    ),
    closeDispatcherOnlyWorkerContribution("project-onboarding-probes", {
      run: async () => ({
        requests: await requestedProbes.run(),
        maintenance: await maintenanceProbes.run(),
      }),
    }),
    closeDispatcherOnlyWorkerContribution(
      "project-suspension-recovery",
      createCorporateProjectRecoveryWorker(input.source, deployment),
    ),
    closeWorkerLoopContribution("gitlab.automation-trigger", {
      ...gitlab,
      recovery: {
        run: async () => ({
          recovery: await gitlab.recovery.run(),
          results: await gitlabResults.run(),
        }),
      },
    }),
    closeReconciliationWorkerContribution("gitlab.webhook-reconciliation", reconciliation),
    closeDispatcherOnlyWorkerContribution(
      "gitlab.automation-events",
      input.ports?.gitlabEventPublisher
        ? createFeature005AutomationEventWorkerStep(
            input.source,
            input.ports.gitlabEventPublisher,
            deployment,
          )
        : createDeferredGitLabEventsStep(input.source, deployment),
    ),
  ]);
  const keys = new Set(result.map((entry) => entry.key));
  if (
    keys.size !== pilotNonLocalWorkerKeys.length ||
    pilotNonLocalWorkerKeys.some((key) => !keys.has(key)) ||
    result.some(
      (entry) =>
        typeof entry.recovery?.run !== "function" ||
        typeof entry.dispatcher?.run !== "function" ||
        typeof entry.commands?.run !== "function",
    )
  )
    throw new Error("CORPORATE_WORKER_PORTS_REQUIRED");
  return result;
}
