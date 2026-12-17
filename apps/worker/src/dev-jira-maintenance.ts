import { randomUUID } from "node:crypto";

import type { DataSource, EntityManager } from "typeorm";

import type { ExactRevisionRef } from "@awp/platform-core";
import { ProjectBindingRepository } from "@awp/platform-persistence-typeorm";
import {
  createSafeCapabilityProbe,
  devQaProjectId,
  devQaWorkspaceId,
  integrationConfigurationHash,
  pilotContentHash,
  type RequestedProbeTarget,
} from "@awp/runtime-composition";

const bindingId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149104";
const intervalMs = 300_000;
const validForMs = 900_000;
type Document = Record<string, unknown>;
type Ref = { id: string; version: number; contentHash?: string };
type Query = Pick<EntityManager, "query">;
type Result = {
  status: "AVAILABLE" | "DEGRADED" | "UNAVAILABLE";
  safeIssueCodes: readonly string[];
};

function object(value: unknown): Document {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("CONFIGURATION_INVALID");
  return parsed as Document;
}

async function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new Error("DEADLINE");
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(new Error("DEADLINE"));
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

function reference(value: unknown): Ref {
  const ref = object(value);
  if (
    typeof ref.id !== "string" ||
    !Number.isInteger(ref.version) ||
    (ref.contentHash !== undefined && typeof ref.contentHash !== "string")
  )
    throw new Error("CONFIGURATION_INVALID");
  return ref as unknown as Ref;
}

async function configuration(
  manager: Query,
  kind: "connector_profile" | "connector_mapping" | "connection",
  ref: Ref,
): Promise<{ content: Document; ref: ExactRevisionRef }> {
  const rows = (await manager.query(
    `SELECT r.content,r.content_hash FROM ${kind}_headers h JOIN ${kind}_revisions r
     ON r.workspace_id=h.workspace_id AND r.header_id=h.id AND r.version=h.current_published_version
     WHERE h.workspace_id=$1 AND h.id=$2 AND r.version=$3 AND r.status='PUBLISHED' FOR SHARE OF h,r`,
    [devQaWorkspaceId, ref.id, ref.version],
  )) as { content: Document; content_hash: string }[];
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    (ref.contentHash !== undefined && row.content_hash !== ref.contentHash) ||
    integrationConfigurationHash(kind, object(row.content)) !== row.content_hash
  )
    throw new Error("CONFIGURATION_INVALID");
  return {
    content: object(row.content),
    ref: { id: ref.id, version: ref.version, contentHash: row.content_hash as `sha256:${string}` },
  };
}

async function targets(manager: Query): Promise<readonly RequestedProbeTarget[]> {
  const rows = (await manager.query(
    `SELECT r.version,r.content,r.content_hash FROM project_integration_binding_headers h
     JOIN project_integration_binding_revisions r ON r.workspace_id=h.workspace_id AND r.project_id=h.project_id
       AND r.header_id=h.id AND r.version=h.current_published_version
     WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.id=$3 AND r.status='PUBLISHED' FOR SHARE OF h,r`,
    [devQaWorkspaceId, devQaProjectId, bindingId],
  )) as { version: number; content: Document; content_hash: string }[];
  const binding = rows[0];
  if (
    rows.length !== 1 ||
    !binding ||
    integrationConfigurationHash("project_integration_binding", object(binding.content)) !==
      binding.content_hash
  )
    throw new Error("BINDING_INVALID");
  const reports = (await manager.query(
    `SELECT id,outcome,subject_version,content_hash,report FROM integration_validation_reports
     WHERE workspace_id=$1 AND project_id=$2 AND subject_kind='BINDING' AND subject_id=$3
     ORDER BY created_at DESC,id DESC LIMIT 1`,
    [devQaWorkspaceId, devQaProjectId, bindingId],
  )) as {
    id: string;
    outcome: string;
    subject_version: number;
    content_hash: string;
    report: unknown;
  }[];
  const report = reports[0];
  if (
    !report ||
    report.outcome !== "VALID" ||
    report.subject_version !== binding.version ||
    report.content_hash !== binding.content_hash
  )
    throw new Error("REPORT_INVALID");
  const content = object(binding.content);
  if (!Array.isArray(content.entries)) throw new Error("BINDING_INVALID");
  const bindingRef = {
    id: bindingId,
    version: binding.version,
    contentHash: binding.content_hash as `sha256:${string}`,
  };
  const validationReportRef = {
    id: report.id,
    version: 1,
    contentHash: pilotContentHash(object(report.report)) as `sha256:${string}`,
  };
  const output: RequestedProbeTarget[] = [];
  for (const [logicalRole, operation] of [
    ["QA_REQUEST_AUTHORITY", "request.create"],
    ["SOURCE_CONTEXT", "request.read"],
  ] as const) {
    const entries = content.entries
      .map(object)
      .filter(
        (entry) =>
          entry.logicalRole === logicalRole &&
          entry.capabilityKey === "operational-work-item" &&
          entry.exactContractVersion === "1.0.0" &&
          entry.environmentScope === "NON_PROD",
      );
    if (entries.length !== 1) throw new Error("BINDING_INVALID");
    const loadedProfile = await configuration(
      manager,
      "connector_profile",
      reference(entries[0]!.profileRef),
    );
    const profile = loadedProfile.content;
    const profileRef = loadedProfile.ref;
    const connectionRef = (
      await configuration(manager, "connection", reference(profile.connectionRef))
    ).ref;
    const mappingRef = profile.mappingRef
      ? (await configuration(manager, "connector_mapping", reference(profile.mappingRef))).ref
      : undefined;
    if (
      !Array.isArray(profile.capabilityConfigurations) ||
      !profile.capabilityConfigurations
        .map(object)
        .some(
          (capability) =>
            capability.capabilityKey === "operational-work-item" &&
            capability.exactContractVersion === "1.0.0" &&
            Array.isArray(capability.environmentScopes) &&
            capability.environmentScopes.includes("NON_PROD") &&
            Array.isArray(capability.operations) &&
            capability.operations.map(object).some((item) => item.operation === operation),
        )
    )
      throw new Error("CONFIGURATION_INVALID");
    output.push({
      workspaceId: devQaWorkspaceId,
      projectId: devQaProjectId,
      bindingRef,
      profileRef,
      connectionRef,
      ...(mappingRef ? { mappingRef } : {}),
      validationReportRef,
      logicalRole,
      capabilityKey: "operational-work-item",
      exactContractVersion: "1.0.0",
      operation,
      environmentScope: "NON_PROD",
    });
  }
  return output;
}

export function createDevJiraMaintenance(input: {
  source: DataSource;
  env: NodeJS.ProcessEnv;
  scope: { workspaceId: string; projectIds: readonly string[] };
  authorize: (target: RequestedProbeTarget, signal: AbortSignal) => Promise<boolean>;
  observe: (target: RequestedProbeTarget, signal: AbortSignal) => Promise<Result>;
}) {
  let nextAttempt = 0;
  return {
    async run() {
      if (
        input.env.AWP_ENVIRONMENT !== "NON_PROD" ||
        input.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
        input.scope.workspaceId !== devQaWorkspaceId ||
        input.scope.projectIds.length !== 1 ||
        input.scope.projectIds[0] !== devQaProjectId ||
        Date.now() < nextAttempt
      )
        return;
      nextAttempt = Date.now() + intervalMs;
      try {
        const result = await input.source.transaction(async (manager) => {
          const [lock] = (await manager.query(
            "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS held",
            ["dev-jira-maintenance"],
          )) as { held: boolean }[];
          if (!lock?.held) return "BUSY";
          const planned = await targets(manager);
          const recent = (await manager.query(
            `SELECT count(*)::int AS count,min(observed_at) AS oldest,min(valid_until) AS expires FROM (
             SELECT DISTINCT ON (logical_role,operation) logical_role,operation,observed_at,valid_until FROM capability_probe_results
             WHERE workspace_id=$1 AND project_id=$2 AND binding_ref=$3::jsonb AND validation_report_ref=$4::jsonb
               AND capability_key='operational-work-item' AND exact_contract_version='1.0.0' AND environment_scope='NON_PROD'
               AND ((logical_role='QA_REQUEST_AUTHORITY' AND operation='request.create') OR (logical_role='SOURCE_CONTEXT' AND operation='request.read'))
             ORDER BY logical_role,operation,observed_at DESC,probe_id DESC) latest`,
            [
              devQaWorkspaceId,
              devQaProjectId,
              JSON.stringify(planned[0]!.bindingRef),
              JSON.stringify(planned[0]!.validationReportRef),
            ],
          )) as { count: number; oldest: Date | string | null; expires: Date | string | null }[];
          if (
            Number(recent[0]?.count) === 2 &&
            recent[0]?.oldest &&
            recent[0]?.expires &&
            new Date(recent[0].expires).getTime() > Date.now() + intervalMs + 10_000 &&
            Date.now() - new Date(recent[0].oldest).getTime() < intervalMs
          )
            return "NOT_DUE";
          const observations = [];
          for (const target of planned) {
            const signal = AbortSignal.timeout(5_000);
            let observation: Result = {
              status: "UNAVAILABLE",
              safeIssueCodes: ["PROVIDER_UNAVAILABLE"],
            };
            try {
              if (await bounded(input.authorize(target, signal), signal)) {
                const value = await bounded(input.observe(target, signal), signal);
                if (
                  !signal.aborted &&
                  (await bounded(input.authorize(target, signal), signal)) &&
                  !signal.aborted &&
                  ["AVAILABLE", "DEGRADED", "UNAVAILABLE"].includes(value.status) &&
                  Array.isArray(value.safeIssueCodes) &&
                  value.safeIssueCodes.every(
                    (code: unknown) =>
                      typeof code === "string" &&
                      [
                        "PROVIDER_UNAVAILABLE",
                        "PROVIDER_RATE_LIMITED",
                        "PROVIDER_PERMISSION_DENIED",
                        "PROVIDER_CAPABILITY_UNSUPPORTED",
                        "PROVIDER_CONFIGURATION_DRIFT",
                      ].includes(code),
                  ) &&
                  (value.status !== "AVAILABLE" || value.safeIssueCodes.length === 0)
                )
                  observation = value;
              }
            } catch {
              observation = { status: "UNAVAILABLE", safeIssueCodes: ["PROVIDER_UNAVAILABLE"] };
            }
            const observedAt = new Date();
            observations.push(
              createSafeCapabilityProbe({
                ...target,
                ...observation,
                probeId: randomUUID(),
                observedAt: observedAt.toISOString(),
                validUntil: new Date(observedAt.getTime() + validForMs).toISOString(),
              }),
            );
          }
          const checked = await targets(manager);
          if (pilotContentHash(checked) !== pilotContentHash(planned))
            throw new Error("CONFIGURATION_CHANGED");
          for (const observation of observations)
            await new ProjectBindingRepository(manager).appendCapabilityProbe(observation);
          return observations.every((observation) => observation.status === "AVAILABLE")
            ? "AVAILABLE"
            : "PROVIDER_UNAVAILABLE";
        });
        if (result === "PROVIDER_UNAVAILABLE")
          console.log("DEV_JIRA_MAINTENANCE code=PROVIDER_UNAVAILABLE");
      } catch (error) {
        const code =
          error instanceof Error &&
          [
            "REPORT_INVALID",
            "BINDING_INVALID",
            "CONFIGURATION_INVALID",
            "CONFIGURATION_CHANGED",
          ].includes(error.message)
            ? error.message
            : "FAILED";
        console.log(`DEV_JIRA_MAINTENANCE code=${code}`);
      }
    },
  };
}
