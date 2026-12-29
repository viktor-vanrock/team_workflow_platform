import { createHash, randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import type { QaOperationalRequestCreateResult } from "@awp/competency-qa/node";
import { JiraTransportError } from "@awp/connector-jira";
import {
  JiraEffectRepository,
  PersistentJiraRequestCreatePort,
  PersistentJiraRequestSubEffectStore,
} from "@awp/connector-jira-persistence-typeorm";
import type {
  ConnectorRuntimeContext,
  OperationalRequestCreateInput,
  OperationalWorkItemTarget,
} from "@awp/connector-sdk";
import {
  type CompleteOperationalObservation,
  type ConnectorCommand,
  defaultClassificationCatalog,
} from "@awp/platform-core";
import {
  type CommandDeliveryScope,
  TypeOrmCommandDeliveryStore,
} from "@awp/platform-persistence-typeorm";

import type { RuntimeEnvironment } from "../config/environment.ts";
import type { CorporateConnectorGrant } from "../pilot/connector-authority.ts";
import type { CorporateConnectorFactories } from "../pilot/connector-factories.ts";
import { devJiraOnlyWorker, devMmCreateBindingsAllowed } from "../pilot/deployment-config.ts";
import {
  devJiraHttpDiagnostic,
  jiraDiagnostic,
  jiraHttpFields,
  jiraLeaseRemainingMs,
  recordJiraLease,
  resetJiraDiagnostic,
  withDevJiraDiagnostic,
} from "../pilot/dev-jira-diagnostic.ts";
import { NetworkRequestError } from "../pilot/network-policy.ts";
import type { CorporateWorkerCommandContext } from "../pilot/worker-command-context.ts";
import { qaUs1OperationalRoute } from "../qa/operational-composition.ts";
import { createUnresolvedCorporateQaResponseChannels } from "./corporate-response-channels.ts";
import type { QaJiraResolvedPins } from "./qa-command-materializer.ts";
import {
  materializeQaJiraRequestConfirmation,
  resolveAndPinQaJiraCommand,
} from "./qa-command-materializer.ts";
import {
  createQaJiraPinnedOperationalBrokerMap,
  createQaJiraPinnedRequestCreatePort,
} from "./qa-operational-broker.ts";
import { revalidateQaJiraRequestCreateEffect } from "./qa-worker-effect-gate.ts";

const scopeOf = (command: ConnectorCommand): CommandDeliveryScope => ({
  workspaceId: command.workspaceId,
  projectId: command.projectId,
  commandId: command.id,
});
const stableUuid = (value: string) => {
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 32).split("");
  hash[12] = "4";
  hash[16] = ((Number.parseInt(hash[16]!, 16) & 3) | 8).toString(16);
  return `${hash.slice(0, 8).join("")}-${hash.slice(8, 12).join("")}-${hash.slice(12, 16).join("")}-${hash.slice(16, 20).join("")}-${hash.slice(20).join("")}`;
};

const safeDeferredReasons = new Set([
  "PILOT_CONTEXT_REQUIRED",
  "PILOT_ACCESS_REVOKED",
  "PILOT_EFFECT_FENCED",
  "PILOT_WINDOW_CLOSED",
  "PILOT_PIN_CONFLICT",
  "PILOT_COHORT_DENIED",
  "PILOT_PURPOSE_DENIED",
  "PILOT_COMMAND_ADMISSION_CONFLICT",
  "DEPLOYMENT_RUNTIME_STOPPED",
  "DEPLOYMENT_STARTUP_REQUIRED",
  "DEPLOYMENT_PEER_MISSING",
  "DEPLOYMENT_LEASE_EXPIRED",
  "DEPLOYMENT_DIGEST_MISMATCH",
  "DEPLOYMENT_REVISION_STALE",
  "DEPLOYMENT_SCOPE_DENIED",
  "DEPLOYMENT_INPUT_UNAVAILABLE",
  "DEPLOYMENT_NETWORK_DENIED",
  "DEPLOYMENT_REGISTRATION_LIMIT",
  "CORPORATE_WORKER_GUARD_UNINITIALIZED",
  "CORPORATE_WORKER_COMMAND_CONTEXT_INVALID",
  "CORPORATE_WORKER_COMMAND_CONTEXT_NESTED",
  "PROJECT_EFFECT_SCOPE_DENIED",
  "PROJECT_EFFECTS_SUSPENDED",
  "PROJECT_EFFECT_ONBOARDING_VERSION_CONFLICT",
  "CORPORATE_JIRA_BINDING_REQUIRED",
  "CORPORATE_JIRA_CONFIGURATION_CONFLICT",
  "CORPORATE_JIRA_LEASE_REQUIRED",
  "COMMAND_EXECUTION_FENCE_REJECTED",
  "COMMAND_CONFIRMATION_STATE_CONFLICT",
  "COMMAND_OUTBOX_STATE_CONFLICT",
  "COMMAND_DELIVERY_STATE_CONFLICT",
  "JIRA_EFFECT_FENCE_REJECTED",
  "JIRA_EFFECT_LEASE_CONFLICT",
  "JIRA_EFFECT_STATE_CONFLICT",
  "JIRA_EFFECT_AMBIGUOUS",
  "JIRA_EFFECT_FAILED_FINAL",
  "JIRA_EFFECT_EXTERNAL_ID_CONFLICT",
  "JIRA_EFFECT_EXTERNAL_OBSERVATION_CONFLICT",
  "JIRA_EFFECT_CONFIRMATION_CONFLICT",
  "JIRA_DRAFT_CREATE_AMBIGUOUS",
  "JIRA_EFFECT_IDENTITY_CONFLICT",
  "JIRA_EFFECT_NOT_FOUND",
  "JIRA_EFFECT_LOOKUP_CONFLICT",
  "JIRA_EFFECT_CLAIM_INVALID",
  "JIRA_EFFECT_LEASE_INVALID",
  "JIRA_EFFECT_MARKER_IDENTITY_MISMATCH",
  "JIRA_REQUEST_SCOPE_MISMATCH",
  "JIRA_REQUEST_OBSERVATION_ID_MISMATCH",
]);

export function corporateJiraDeferredReason(error: unknown): string {
  if (error instanceof Error && safeDeferredReasons.has(error.message)) return error.message;
  if (error instanceof TypeError) return "OTHER_TYPE_ERROR";
  if (error instanceof RangeError) return "OTHER_RANGE_ERROR";
  if (error instanceof SyntaxError) return "OTHER_SYNTAX_ERROR";
  return error instanceof Error ? "OTHER_ERROR" : "OTHER";
}

export function safeJiraErrorDetails(error: unknown): string {
  try {
    let errorClass = "OTHER";
    if (error instanceof NetworkRequestError) errorClass = "NetworkRequestError";
    else if (error instanceof JiraTransportError) errorClass = "JiraTransportError";
    else if (error instanceof TypeError) errorClass = "TypeError";
    else if (error instanceof RangeError) errorClass = "RangeError";
    else if (error instanceof SyntaxError) errorClass = "SyntaxError";
    else if (error instanceof Error && Object.getPrototypeOf(error) === Error.prototype)
      errorClass = "Error";
    const codes = new Map([
      ["CORPORATE_CONNECTOR_DENIED", "CONNECTOR_BOUNDARY_DENIED"],
      ["NETWORK_POLICY_INVALID", "NETWORK_POLICY_INVALID"],
      ["VAULT_REQUEST_FAILED", "CREDENTIAL_UNAVAILABLE"],
      ["VAULT_WORKLOAD_AUTHENTICATION_FAILED", "CREDENTIAL_UNAVAILABLE"],
      ["SECRET_USE_DENIED", "CREDENTIAL_UNAVAILABLE"],
      ["SECRET_VERSION_UNAVAILABLE", "CREDENTIAL_UNAVAILABLE"],
      ["SECRET_VALUE_INVALID", "CREDENTIAL_UNAVAILABLE"],
      ["JIRA_SECRET_LEASE_EXPIRED", "CREDENTIAL_UNAVAILABLE"],
      ["JIRA_SECRET_LEASE_EMPTY", "CREDENTIAL_UNAVAILABLE"],
      ["JIRA_DIALECT_UNSUPPORTED", "DIALECT_UNSUPPORTED"],
    ]);
    let detail = error instanceof Error ? (codes.get(error.message) ?? "UNKNOWN") : "UNKNOWN";
    if (error instanceof NetworkRequestError && error.category === "POLICY")
      detail = "NETWORK_POLICY_DENIED";
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      [
        "CERT_HAS_EXPIRED",
        "CERT_NOT_YET_VALID",
        "DEPTH_ZERO_SELF_SIGNED_CERT",
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "ERR_TLS_CERT_ALTNAME_INVALID",
      ].includes(error.code)
    )
      detail = "TLS";
    return `detail=${jiraDiagnostic()?.detail ?? detail} errorClass=${errorClass}`;
  } catch {
    return "detail=UNKNOWN errorClass=OTHER";
  }
}

export function qaJiraExecutionLeaseMs(env: NodeJS.ProcessEnv): number {
  return devJiraOnlyWorker({ component: "worker", env }) ? 120_000 : 30_000;
}

export function logDevJiraCreateStage(draftId: unknown, code: string): void {
  if (
    !devJiraOnlyWorker({ component: "worker", env: process.env }) ||
    typeof draftId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(draftId) ||
    !new Set([
      "JIRA_CREATED",
      "POST_ID_RECEIVED",
      "POST_ID_RECORDED",
      "RECORD_CREATED_FAILED",
      "READ_BACK_STARTED",
      "READ_BACK_SUCCEEDED",
      "READ_BACK_FAILED",
      "MATERIALIZATION_STARTED",
      "MATERIALIZATION_SUCCEEDED",
      "MATERIALIZATION_FAILED",
      "LEASE_EXPIRED",
      "FENCE_REJECTED",
    ]).has(code)
  )
    return;
  const diagnostic = jiraDiagnostic();
  const sent =
    diagnostic && (code === "POST_ID_RECEIVED" || code === "POST_ID_RECORDED")
      ? ` post_sent=${diagnostic.postSent}`
      : "";
  console.info(
    `DEV_JIRA_CREATE code=${code} draftSuffix=${draftId.slice(-8).toLowerCase()}${sent} leaseRemainingMs=${jiraLeaseRemainingMs()}`,
  );
}

type JiraCreateFailureStage =
  | "PRE_POST_CHECK"
  | "POST"
  | "POST_PARSE"
  | "POST_RECORD"
  | "SCOPE_OR_SUBEFFECT"
  | "READ_BACK"
  | "OTHER";

export function logDevJiraCreateFailure(
  stage: JiraCreateFailureStage,
  error: unknown,
  draftId?: unknown,
): void {
  if (!devJiraOnlyWorker({ component: "worker", env: process.env })) return;
  if (
    ![
      "PRE_POST_CHECK",
      "POST",
      "POST_PARSE",
      "POST_RECORD",
      "SCOPE_OR_SUBEFFECT",
      "READ_BACK",
      "OTHER",
    ].includes(stage)
  )
    return;
  let category = "OTHER";
  let status = "";
  if (error instanceof NetworkRequestError) {
    if (["TIMEOUT", "NETWORK", "POLICY", "FORMAT"].includes(error.category))
      category = error.category;
  } else if (
    error instanceof JiraTransportError &&
    Number.isInteger(error.status) &&
    error.status! >= 300 &&
    error.status! <= 599
  ) {
    category = "HTTP";
    status = ` status=${error.status}`;
  } else if (error instanceof JiraTransportError && error.code === "JIRA_RESPONSE_TOO_LARGE") {
    category = "FORMAT";
  } else if (
    error instanceof JiraTransportError &&
    [
      "JIRA_PATH_FORBIDDEN",
      "JIRA_EGRESS_FORBIDDEN",
      "JIRA_ORIGIN_NOT_ALLOWLISTED",
      "JIRA_TLS_REQUIRED",
    ].includes(error.code)
  ) {
    category = "POLICY";
  } else if (stage === "POST_PARSE" || error instanceof SyntaxError) {
    category = "PARSE";
  }
  try {
    const diagnostic = jiraDiagnostic();
    const sent = diagnostic ? ` post_sent=${diagnostic.postSent}` : "";
    const http = diagnostic?.http
      ? ` ${jiraHttpFields(diagnostic.http)}`
      : ` leaseRemainingMs=${jiraLeaseRemainingMs()} responseReceived=false httpStatus=0 bodyBytes=0 elapsedMs=0 reauthAfterResponse=not_reached parsed=fail hasId=false`;
    const suffix =
      typeof draftId === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(draftId)
        ? ` draftSuffix=${draftId.slice(-8).toLowerCase()}`
        : "";
    console.info(
      `DEV_JIRA_CREATE code=CREATE_FAILED stage=${stage} category=${category}${status} ${safeJiraErrorDetails(error)}${sent}${http}${suffix}`,
    );
  } catch {
    return;
  }
}

export interface CorporateJiraCreateObservationAuthority {
  read(
    command: ConnectorCommand,
    pins: QaJiraResolvedPins,
    result: QaOperationalRequestCreateResult,
  ): Promise<CompleteOperationalObservation>;
}

/** Non-local request.create only. Other Jira operations remain for their own scoped consumers. */
export function createQaJiraCorporateWorkerSteps(
  input: Readonly<{
    source: DataSource;
    environment: RuntimeEnvironment;
    grants: readonly CorporateConnectorGrant[];
    factories: CorporateConnectorFactories;
    commands: CorporateWorkerCommandContext;
    createObservation: CorporateJiraCreateObservationAuthority;
  }>,
) {
  const deployment = input.environment.deployment;
  if (
    !input.source.isInitialized ||
    input.environment.profile !== "non-local" ||
    input.environment.environmentScope !== "NON_PROD" ||
    !deployment ||
    typeof input.createObservation?.read !== "function"
  )
    throw new Error("CORPORATE_JIRA_WORKER_REQUIRED");
  const filter = {
    workspaceId: deployment.workspaceId,
    projectIds: deployment.projectIds,
    operations: ["request.create"],
    mattermostCreateSource: "EXCLUDE" as const,
    mattermostAssignSource: "EXCLUDE" as const,
  };
  const delivery = new TypeOrmCommandDeliveryStore(input.source);
  const effects = new JiraEffectRepository(input.source);
  const owner = randomUUID();
  const pending: CommandDeliveryScope[] = [];
  const bindingFor = (command: ConnectorCommand) => {
    const grants = input.grants.filter(
      ({ binding, integrationBindingRef }) =>
        binding.provider === "JIRA" &&
        binding.workspaceId === command.workspaceId &&
        binding.projectId === command.projectId &&
        integrationBindingRef.id === command.bindingRef.id &&
        integrationBindingRef.version === command.bindingRef.version &&
        binding.profileRef.id === command.profileRef.id &&
        binding.profileRef.version === command.profileRef.version,
    );
    if (grants.length !== 1) throw new Error("CORPORATE_JIRA_BINDING_REQUIRED");
    return grants[0]!;
  };
  return Object.freeze({
    recovery: Object.freeze({
      run: async () => (await delivery.recoverExpired(new Date(), 50, filter)).length,
    }),
    dispatcher: Object.freeze({
      run: async () => {
        const now = new Date();
        const claims = await delivery.claim(
          now,
          new Date(now.getTime() + 15_000),
          20,
          ["operational-work-item"],
          filter,
        );
        for (const claim of claims)
          pending.push(
            scopeOf(
              await delivery.acknowledgeEnqueued(
                claim.outbox,
                now,
                new Date(now.getTime() + 15_000),
              ),
            ),
          );
        return claims.length;
      },
    }),
    commands: Object.freeze({
      run: async () =>
        withDevJiraDiagnostic(async () => {
          const scope = pending.shift();
          if (!scope) return 0;
          const command = await delivery.load(scope);
          if (!command) throw new Error("CORPORATE_JIRA_COMMAND_NOT_FOUND");
          let stage: "OTHER" | "RECORD_CREATED" | "READ_BACK" | "MATERIALIZATION" = "OTHER";
          let failureStage: JiraCreateFailureStage = "OTHER";
          let createFailureLogged = false;
          let leaseExpiresAt: Date | undefined;
          const logStage = (code: string) =>
            logDevJiraCreateStage(command.source.intakeDraftId, code);
          try {
            await input.commands.guard.assertCommandAllowed(command);
            const grant = bindingFor(command);
            const pins = await resolveAndPinQaJiraCommand(input.source, command, input.environment);
            if (
              pins.connectionRef.id !== grant.binding.connectionRef.id ||
              pins.connectionRef.version !== grant.binding.connectionRef.version
            )
              throw new Error("CORPORATE_JIRA_CONFIGURATION_CONFLICT");
            const gate = await revalidateQaJiraRequestCreateEffect(input.source, command, pins);
            const dispatched = await delivery.markDispatched(
              scope,
              gate.evaluatedAt,
              qaJiraExecutionLeaseMs(process.env),
              gate,
            );
            if (!dispatched.executionLeaseExpiresAt)
              throw new Error("CORPORATE_JIRA_LEASE_REQUIRED");
            leaseExpiresAt = dispatched.executionLeaseExpiresAt;
            recordJiraLease(leaseExpiresAt);
            await effects.ensure({
              id: stableUuid(`jira-effect:${dispatched.effectIdempotencyKey}`),
              commandId: dispatched.id,
              effectId: dispatched.effectIdempotencyKey,
              connectionRef: pins.connectionRef,
              profileRef: pins.profileRef,
              operation: dispatched.capability.operation,
              targetHash: dispatched.targetHash,
              payloadHash: dispatched.payloadHash,
              marker: dispatched.effectIdempotencyKey,
              now: gate.evaluatedAt,
            });
            const claim = await effects.claim(
              dispatched.effectIdempotencyKey,
              `${owner}:${dispatched.attemptCount}`,
              new Date(),
              dispatched.executionLeaseExpiresAt,
            );
            const transport = input.factories.jiraTransport(grant.binding.ref.id);
            const broker = createQaJiraPinnedOperationalBrokerMap(pins, transport, {
              awpProjectId: command.projectId,
              port: new PersistentJiraRequestCreatePort(
                createQaJiraPinnedRequestCreatePort(
                  pins,
                  transport,
                  command.projectId,
                  (phase) => {
                    failureStage = phase === "REQUEST" ? "POST" : "POST_PARSE";
                  },
                  devJiraHttpDiagnostic,
                ),
                effects,
                claim,
                {
                  ambiguousOnCreateFailure: devJiraOnlyWorker({
                    component: "worker",
                    env: process.env,
                  }),
                  onCreateStart: () => {
                    resetJiraDiagnostic();
                    failureStage = "PRE_POST_CHECK";
                  },
                  onCreateFailure: (error) => {
                    logDevJiraCreateFailure(failureStage, error, command.source?.intakeDraftId);
                    createFailureLogged = true;
                  },
                  onCreateIdReceived: () => logStage("POST_ID_RECEIVED"),
                  onCreateIdRecorded: () => logStage("POST_ID_RECORDED"),
                  onCreated: () => {
                    logStage("JIRA_CREATED");
                    stage = "RECORD_CREATED";
                    failureStage = "POST_RECORD";
                  },
                  onScopeOrSubEffect: () => {
                    failureStage = "SCOPE_OR_SUBEFFECT";
                  },
                  onObserve: () => {
                    stage = "READ_BACK";
                    failureStage = "READ_BACK";
                    logStage("READ_BACK_STARTED");
                  },
                },
              ),
              receipts: new PersistentJiraRequestSubEffectStore(effects, claim),
            });
            const context: ConnectorRuntimeContext = {
              scope: {
                kind: "PROJECT",
                workspaceId: command.workspaceId,
                projectId: command.projectId,
              },
              actor: {
                kind: "SERVICE",
                principalId: grant.binding.servicePrincipalId,
                serviceKey: grant.serviceIdentity.serviceKey,
              },
              correlationId: command.correlationId,
              causationId: command.causationId,
              effectIdempotencyKey: command.effectIdempotencyKey,
              profileRef: command.profileRef,
              classification: defaultClassificationCatalog.reference(command.dataClassificationKey),
              signal: new AbortController().signal,
            };
            const result = await input.commands.run(
              dispatched,
              async () =>
                await broker[qaUs1OperationalRoute].invoke(
                  context,
                  dispatched.target as OperationalWorkItemTarget,
                  dispatched.payload as OperationalRequestCreateInput,
                ),
            );
            if ((stage as string) !== "READ_BACK") {
              stage = "READ_BACK";
              failureStage = "READ_BACK";
              logStage("READ_BACK_STARTED");
            }
            const observation = await input.createObservation.read(
              dispatched,
              pins,
              result as QaOperationalRequestCreateResult,
            );
            logStage("READ_BACK_SUCCEEDED");
            stage = "MATERIALIZATION";
            failureStage = "OTHER";
            logStage("MATERIALIZATION_STARTED");
            await delivery.confirmWith(
              scope,
              result,
              new Date(),
              async (manager, current) =>
                await materializeQaJiraRequestConfirmation(
                  input.source,
                  manager,
                  current,
                  result as QaOperationalRequestCreateResult,
                  pins,
                  observation,
                  createUnresolvedCorporateQaResponseChannels(),
                  devMmCreateBindingsAllowed(deployment, process.env) ? { mattermostCreateBinding: true } : undefined,
                ),
              {
                attemptCount: dispatched.attemptCount,
                leaseExpiresAt: dispatched.executionLeaseExpiresAt,
              },
            );
            logStage("MATERIALIZATION_SUCCEEDED");
            return 1;
          } catch (error) {
            if (!createFailureLogged)
              logDevJiraCreateFailure(failureStage, error, command.source?.intakeDraftId);
            const fenceRejected =
              error instanceof Error &&
              (error.message === "COMMAND_EXECUTION_FENCE_REJECTED" ||
                error.message === "JIRA_EFFECT_FENCE_REJECTED");
            if (fenceRejected)
              logStage(
                leaseExpiresAt && leaseExpiresAt.getTime() <= Date.now()
                  ? "LEASE_EXPIRED"
                  : "FENCE_REJECTED",
              );
            if (stage === "READ_BACK") logStage("READ_BACK_FAILED");
            if ((stage as string) === "RECORD_CREATED") logStage("RECORD_CREATED_FAILED");
            if (stage === "MATERIALIZATION") logStage("MATERIALIZATION_FAILED");
            // Never log provider errors or tokens. Durable recovery preserves marked-effect semantics.
            const reason = corporateJiraDeferredReason(error);
            const detail =
              reason.startsWith("OTHER") &&
              devJiraOnlyWorker({ component: "worker", env: process.env })
                ? ` ${safeJiraErrorDetails(error)}`
                : "";
            console.error(`CORPORATE_JIRA_COMMAND_DEFERRED reasonCode=${reason}${detail}`);
            return 0;
          }
        }),
    }),
  });
}
