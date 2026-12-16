import { describe, expect, it, vi } from "vitest";

import { TypeOrmCorporateScopedAccessRepository } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { publishDevPilotCohort } from "../../../tools/deploy/dev-pilot-cohort.mts";

const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
const input = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
  actorId: "00000000-0000-4000-8000-000000000001",
  env,
};

describe("demo cohort publication", () => {
  it.each([
    { ...input, env: { ...env, AWP_ENVIRONMENT: "PROD" } },
    { ...input, env: { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" } },
    { ...input, workspaceId: "00000000-0000-4000-8000-000000000002" },
    { ...input, projectId: "00000000-0000-4000-8000-000000000003" },
  ])("rejects environment or scope before database access", async (denied) => {
    const query = vi.fn();
    await expect(
      publishDevPilotCohort(
        {} as never,
        { queryRunner: { isTransactionActive: true }, query } as never,
        denied,
      ),
    ).rejects.toThrow("DEV_PILOT_COHORT_SCOPE_DENIED");
    expect(query).not.toHaveBeenCalled();
  });
  it("rejects a missing configured member without publishing", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: input.actorId,
          kind: "SERVICE",
          issuer: "urn:awp:bootstrap",
          subject: "dev-runtime-configuration",
        },
      ]);
    await expect(
      publishDevPilotCohort(
        {} as never,
        { queryRunner: { isTransactionActive: true }, query } as never,
        { ...input, demoSet: { memberPrincipalId: "30000000-0000-4000-8000-000000000003" } },
      ),
    ).rejects.toThrow("DEV_PILOT_COHORT_MEMBER_DENIED");
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[1]).toEqual([
      [input.actorId, "30000000-0000-4000-8000-000000000003"],
    ]);
  });
  it("rejects a non-human cohort member before publication", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: input.actorId,
          kind: "SERVICE",
          issuer: "urn:awp:bootstrap",
          subject: "dev-runtime-configuration",
        },
        {
          id: "816449ad-e01d-44da-a2db-2df4622fd45a",
          kind: "SERVICE",
          issuer: "issuer",
          subject: "member",
        },
      ]);
    await expect(
      publishDevPilotCohort(
        {} as never,
        { queryRunner: { isTransactionActive: true }, query } as never,
        input,
      ),
    ).rejects.toThrow("DEV_PILOT_COHORT_MEMBER_DENIED");
    expect(query).toHaveBeenCalledTimes(2);
  });
  it("rejects a human without current project permission without writing grants", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: input.actorId,
          kind: "SERVICE",
          issuer: "urn:awp:bootstrap",
          subject: "dev-runtime-configuration",
        },
        {
          id: "816449ad-e01d-44da-a2db-2df4622fd45a",
          kind: "HUMAN",
          issuer: "issuer",
          subject: "member",
        },
      ]);
    const workspace = vi
      .spyOn(TypeOrmCorporateScopedAccessRepository.prototype, "getWorkspace")
      .mockResolvedValue({ state: "ACTIVE" } as never);
    const project = vi
      .spyOn(TypeOrmCorporateScopedAccessRepository.prototype, "getProject")
      .mockResolvedValue({
        state: "ACTIVE",
        classification: { key: "INTERNAL", rank: 1 },
      } as never);
    const facts = vi
      .spyOn(TypeOrmCorporateScopedAccessRepository.prototype, "authorizationFacts")
      .mockResolvedValue({ entitlements: [], roleAssignments: [] } as never);
    try {
      await expect(
        publishDevPilotCohort(
          {} as never,
          { queryRunner: { isTransactionActive: true }, query } as never,
          input,
        ),
      ).rejects.toThrow("DEV_PILOT_COHORT_MEMBER_DENIED");
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      workspace.mockRestore();
      project.mockRestore();
      facts.mockRestore();
    }
  });
});
