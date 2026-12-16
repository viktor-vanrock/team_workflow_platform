import { describe, expect, it, vi } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import { matchesDevOnboardingPin } from "../../../packages/runtime-composition/src/pilot/dev-onboarding-pin.ts";

const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
const scope = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
};
const onboardingId = "00000000-0000-4000-8000-000000000001";
const revisionId = "00000000-0000-4000-8000-000000000002";
const nextId = "00000000-0000-4000-8000-000000000003";
const pinned = {
  ...scope,
  onboardingId,
  revisionId,
  version: 1,
  stage: "DRAFT",
  operationalState: "ACTIVE",
};
const pinnedHash = pilotContentHash(pinned) as `sha256:${string}`;
const pin = { id: revisionId, version: 1, contentHash: pinnedHash };
const current = { ...pinned, revisionId: nextId, version: 2, stage: "VALIDATING" };
const row = {
  onboarding_id: onboardingId,
  current_version: 2,
  current_stage: "VALIDATING",
  current_operational_state: "ACTIVE",
  revision_id: nextId,
  content_hash: pilotContentHash(current),
  semantic_body: { ...current, contentHash: pilotContentHash(current) },
  pinned_id: revisionId,
  pinned_version: 1,
  pinned_hash: pinnedHash,
  pinned_body: { ...pinned, contentHash: pinnedHash },
};

describe("dev onboarding pin", () => {
  it("accepts a verified later revision", async () => {
    expect(
      await matchesDevOnboardingPin({ query: vi.fn().mockResolvedValue([row]) }, scope, pin, env),
    ).toBe(true);
  });
  it.each([
    { ...row, onboarding_id: "other" },
    { ...row, pinned_body: { ...row.pinned_body, stage: "SHADOW" } },
    { ...row, current_version: 0 },
    { ...row, current_operational_state: "SUSPENDED" },
    { ...row, semantic_body: { ...row.semantic_body, projectId: "other" } },
    { ...row, semantic_body: { ...row.semantic_body, stage: "DRAFT" } },
  ])("rejects mismatched or tampered revisions", async (value) => {
    expect(
      await matchesDevOnboardingPin({ query: vi.fn().mockResolvedValue([value]) }, scope, pin, env),
    ).toBe(false);
  });
  it.each([
    { ...env, AWP_ENVIRONMENT: "PROD" },
    { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" },
  ])("rejects absent dev flags before querying", async (flags) => {
    const query = vi.fn();
    expect(await matchesDevOnboardingPin({ query }, scope, pin, flags)).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });
});
