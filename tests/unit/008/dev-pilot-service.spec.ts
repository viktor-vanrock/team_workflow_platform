import { describe, expect, it, vi } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import {
  devPilotCohortId,
  devPilotServiceProofSchema,
  verifyDevPilotServiceProof,
} from "../../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts";
import { publishDevWorkerFence } from "../../../packages/runtime-composition/src/pilot/dev-pilot-service.ts";
import { PilotEffectGuard } from "../../../packages/runtime-composition/src/pilot/effect-guard.ts";

const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
const scope = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
};
const actorRef = "00000000-0000-4000-8000-000000000001";
const recordBody = {
  ...scope,
  id: devPilotCohortId,
  version: 1,
  schemaVersion: 1 as const,
  kind: "COHORT" as const,
  actorRef,
  correlationId: "00000000-0000-4000-8000-000000000002",
  createdAt: "2026-01-01T00:00:00.000Z",
  body: {},
};
const record = { ...recordBody, contentHash: pilotContentHash(recordBody) };
const subject = {
  schema: devPilotServiceProofSchema,
  kind: "COHORT",
  ...scope,
  recordId: record.id,
  version: 1,
  recordHash: record.contentHash,
  servicePrincipalId: actorRef,
};
const validProof = {
  subject,
  subject_hash: pilotContentHash(subject),
  initiator_id: actorRef,
  approver_id: null,
  kind: "SERVICE",
  issuer: "urn:awp:bootstrap",
  identity_subject: "dev-runtime-configuration",
};

describe("dev pilot SERVICE confirmation", () => {
  it("accepts a separate proof for the exact immutable record", async () => {
    const query = vi.fn().mockResolvedValue([validProof]);
    expect(await verifyDevPilotServiceProof({ query } as never, record, env)).toBe(true);
  });
  it.each([
    { ...validProof, kind: "HUMAN" },
    { ...validProof, approver_id: actorRef },
    { ...validProof, subject_hash: "sha256:wrong" },
    { ...validProof, initiator_id: "other" },
    { ...validProof, identity_subject: "other" },
  ])("rejects a proof with a mismatched service or target", async (proof) => {
    expect(
      await verifyDevPilotServiceProof(
        { query: vi.fn().mockResolvedValue([proof]) } as never,
        record,
        env,
      ),
    ).toBe(false);
  });
  it.each([
    { component: "worker", env: { ...env, AWP_ENVIRONMENT: "PROD" }, scope },
    { component: "worker", env: { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" }, scope },
    { component: "api", env, scope },
    {
      component: "worker",
      env,
      scope: { ...scope, workspaceId: "00000000-0000-4000-8000-000000000003" },
    },
    {
      component: "worker",
      env,
      scope: { ...scope, projectId: "00000000-0000-4000-8000-000000000004" },
    },
  ])(
    "rejects a non-worker, missing dev flag or foreign scope before publication",
    async ({ component, env: flags, scope: target }) => {
      const transaction = vi.fn();
      await expect(
        publishDevWorkerFence(
          { transaction } as never,
          {
            component,
            policy: { workspaceId: target.workspaceId, projectIds: [target.projectId] },
          } as never,
          flags,
        ),
      ).rejects.toThrow("DEV_PILOT_FENCE_SCOPE_DENIED");
      expect(transaction).not.toHaveBeenCalled();
    },
  );
  it("the real guard denies the old instance after the current fence changes", async () => {
    const oldInstance = "00000000-0000-4000-8000-000000000010";
    const newInstance = "00000000-0000-4000-8000-000000000011";
    const ref = {
      id: "00000000-0000-4000-8000-000000000012",
      version: 1,
      contentHash: `sha256:${"a".repeat(64)}` as const,
    };
    const current = {
      ...scope,
      mode: "COHORT_WRITES" as const,
      environment: "NON_PROD" as const,
      fenceRef: ref,
      cohortRef: ref,
      deploymentRef: ref,
      runtimeInstanceId: newInstance,
      projectIds: [scope.projectId],
      principalIds: [actorRef],
      startsAt: "2020-01-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
      revoked: false,
    };
    const guard = new PilotEffectGuard(
      { assertEffectsAllowed: async () => ({}) } as never,
      { current: async () => current, authorize: async () => true },
      oldInstance,
      Date.now,
      { assertReady: async () => {} },
    );
    await expect(
      guard.assertEffectsAllowed(scope, 1, {
        principalId: actorRef,
        purpose: "BUSINESS",
        fenceRef: ref,
        cohortRef: ref,
        deploymentRef: ref,
      }),
    ).rejects.toThrow("PILOT_EFFECT_FENCED");
  });
});
