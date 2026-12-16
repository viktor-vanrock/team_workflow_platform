import { afterEach, describe, expect, it, vi } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import {
  devPilotCohortId,
  devPilotFenceId,
  devPilotPrincipalId,
  devPilotServiceProofSchema,
} from "../../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts";
import { PublishedPilotFence } from "../../../packages/runtime-composition/src/pilot/published-fence.ts";

const scope = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
};
const actorRef = "00000000-0000-4000-8000-000000000001";
const instanceId = "00000000-0000-4000-8000-000000000002";
const onboardingId = "00000000-0000-4000-8000-000000000003";
const revisionId = "00000000-0000-4000-8000-000000000004";
const deploymentId = "00000000-0000-4000-8000-000000000005";
const onboardingBody = {
  ...scope,
  onboardingId,
  revisionId,
  version: 1,
  stage: "PILOT_ACTIVE",
  operationalState: "ACTIVE",
};
const onboardingHash = pilotContentHash(onboardingBody);
const cohortBody = {
  schema: "urn:awp:demo:pilot-cohort:v1",
  cohortId: devPilotCohortId,
  version: 1,
  state: "CURRENT",
  projects: [
    { ...scope, onboardingRef: { id: revisionId, version: 1, contentHash: onboardingHash } },
  ],
  userIds: [devPilotPrincipalId],
  startAt: "1970-01-01T00:00:00.000Z",
  endAt: "2099-01-01T00:00:00.000Z",
};
const cohort = { ...cohortBody, contentHash: pilotContentHash(cohortBody) };
function makeRow(kind: "COHORT" | "FENCE", body: unknown, correlationId: string) {
  const semantic_body = {
    ...scope,
    id: kind === "COHORT" ? devPilotCohortId : devPilotFenceId,
    kind,
    version: 1,
    schemaVersion: 1,
    actorRef,
    correlationId,
    createdAt: "2026-01-01T00:00:00.000Z",
    body,
  };
  return {
    semantic_body,
    record_id: semantic_body.id,
    current_version: 1,
    content_hash: pilotContentHash(semantic_body),
  };
}
const cohortRow = makeRow("COHORT", cohort, "00000000-0000-4000-8000-000000000006");
const fenceRow = makeRow(
  "FENCE",
  {
    schemaVersion: 1,
    mode: "COHORT_WRITES",
    environment: "NON_PROD",
    deploymentRef: { id: deploymentId, version: 1, contentHash: `sha256:${"a".repeat(64)}` },
    cohortRef: { id: devPilotCohortId, version: 1, contentHash: cohortRow.content_hash },
    runtimeInstanceId: instanceId,
    startsAt: cohort.startAt,
    expiresAt: cohort.endAt,
    revoked: false,
  },
  "00000000-0000-4000-8000-000000000007",
);
function proof(row: typeof cohortRow) {
  const subject = {
    schema: devPilotServiceProofSchema,
    kind: row.semantic_body.kind,
    ...scope,
    recordId: row.record_id,
    version: 1,
    recordHash: row.content_hash,
    servicePrincipalId: actorRef,
  };
  return {
    subject,
    subject_hash: pilotContentHash(subject),
    initiator_id: actorRef,
    approver_id: null,
    kind: "SERVICE",
    issuer: "urn:awp:bootstrap",
    identity_subject: "dev-runtime-configuration",
  };
}
function fixture(stage = "PILOT_ACTIVE") {
  const query = vi.fn(async (sql: string, args: string[]) => {
    if (sql.includes("h.kind='FENCE'")) return [fenceRow];
    if (sql.includes("h.kind='COHORT'")) return [cohortRow];
    if (sql.includes("FROM platform_actions")) return [];
    if (sql.includes("FROM approvals ap"))
      return [proof(args[2] === cohortRow.semantic_body.correlationId ? cohortRow : fenceRow)];
    if (sql.includes("FROM project_onboarding_headers"))
      return [
        {
          onboarding_id: onboardingId,
          revision_id: revisionId,
          current_version: 1,
          content_hash: onboardingHash,
          semantic_body: { ...onboardingBody, stage, contentHash: onboardingHash },
        },
      ];
    throw new Error("unexpected query");
  });
  return new PublishedPilotFence({ isInitialized: true, query } as never, scope.workspaceId, [
    scope.projectId,
  ]);
}
afterEach(() => vi.unstubAllEnvs());
describe("dev pilot fence SERVICE proof", () => {
  it("accepts a newer verified dev-worker onboarding while the standard reader rejects it", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const next = { ...onboardingBody, version: 2, revisionId: deploymentId, stage: "VALIDATING" };
    const nextHash = pilotContentHash(next);
    const query = vi.fn(async (sql: string, args: string[]) => {
      if (sql.includes("h.kind='FENCE'")) return [fenceRow];
      if (sql.includes("h.kind='COHORT'")) return [cohortRow];
      if (sql.includes("FROM platform_actions")) return [];
      if (sql.includes("FROM approvals ap"))
        return [proof(args[2] === cohortRow.semantic_body.correlationId ? cohortRow : fenceRow)];
      if (sql.includes("p.revision_id AS pinned_id"))
        return [
          {
            onboarding_id: onboardingId,
            current_version: 2,
            current_stage: "VALIDATING",
            current_operational_state: "ACTIVE",
            revision_id: deploymentId,
            content_hash: nextHash,
            semantic_body: { ...next, contentHash: nextHash },
            pinned_id: revisionId,
            pinned_version: 1,
            pinned_hash: onboardingHash,
            pinned_body: { ...onboardingBody, contentHash: onboardingHash },
          },
        ];
      if (sql.includes("FROM project_onboarding_headers"))
        return [
          {
            onboarding_id: onboardingId,
            revision_id: deploymentId,
            current_version: 2,
            content_hash: nextHash,
            semantic_body: { ...next, contentHash: nextHash },
          },
        ];
      throw new Error("unexpected query");
    });
    const source = { isInitialized: true, query } as never;
    const flags = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
    const worker = new PublishedPilotFence(
      source,
      scope.workspaceId,
      [scope.projectId],
      "qa.request.confirm",
      { component: "worker", env: flags },
    );
    expect(await worker.current(scope)).toMatchObject({ runtimeInstanceId: instanceId });
    const api = new PublishedPilotFence(
      source,
      scope.workspaceId,
      [scope.projectId],
      "qa.request.confirm",
      { component: "api", env: flags },
    );
    expect(await api.current(scope)).toMatchObject({ runtimeInstanceId: instanceId });
    for (const deniedFlags of [
      { ...flags, AWP_ENVIRONMENT: "PROD" },
      { ...flags, AWP_SUPERADMIN_ENVIRONMENT: "prod" },
    ]) {
      const denied = new PublishedPilotFence(
        source,
        scope.workspaceId,
        [scope.projectId],
        "qa.request.confirm",
        { component: "api", env: deniedFlags },
      );
      expect(await denied.current(scope)).toBeUndefined();
    }
    expect(
      await api.current({ ...scope, projectId: "00000000-0000-4000-8000-000000000099" }),
    ).toBeUndefined();
    const standard = new PublishedPilotFence(source, scope.workspaceId, [scope.projectId]);
    expect(await standard.current(scope)).toBeUndefined();
  });
  it("does not relax the stage for a reader without the worker-only option", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    expect(await fixture("DRAFT").current(scope)).toBeUndefined();
  });
  it("loads the independently proven cohort and fence only under both dev flags", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const reader = fixture();
    expect(await reader.current(scope)).toMatchObject({
      runtimeInstanceId: instanceId,
      principalIds: [devPilotPrincipalId],
      fenceRef: { id: devPilotFenceId },
    });
    vi.stubEnv("AWP_ENVIRONMENT", "PROD");
    expect(await reader.current(scope)).toBeUndefined();
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "prod");
    expect(await reader.current(scope)).toBeUndefined();
  });
});
