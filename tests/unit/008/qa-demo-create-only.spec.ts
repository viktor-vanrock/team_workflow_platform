import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertDemoBindingStrategy,
  demoCreateOnlyActive,
} from "../../../apps/api/src/extensions/onboarding/demo-create-only.ts";
import {
  isCurrentPublishedDemoBinding,
  preservesDemoPilotOnboarding,
} from "../../../apps/api/src/extensions/onboarding/validation.application.ts";
import {
  qaValidationCapabilityRequirementSetV2,
  qaValidationCapabilityRequirementSetV3,
  resolveQaCapabilityRequirementSet,
} from "../../../packages/competency-qa/src/capability-requirements-v2.ts";
import { qaValidationWorkTypeDefinitionV15 } from "../../../packages/competency-qa/src/manifest-v1.5.ts";
import { qaValidationWorkTypeDefinitionV16 } from "../../../packages/competency-qa/src/manifest-v1.6.ts";
import { activateQaDemoCreateOnly } from "../../../packages/runtime-composition/src/bootstrap/qa-demo-create-only.ts";
import { assertDemoJiraSourceConnection } from "../../../packages/runtime-composition/src/jira/qa-command-materializer.ts";
import { assertJiraDemoTransitionConfigured } from "../../../packages/runtime-composition/src/pilot/completion-runtime.ts";

afterEach(() => vi.unstubAllEnvs());
const dev = () => {
  vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
  vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
};
const binding = {
  entries: [
    {
      logicalRole: "QA_REQUEST_AUTHORITY",
      capabilityKey: "operational-work-item",
      profileRef: { id: "profile", version: 1 },
    },
  ],
};

describe("dev create-only QA", () => {
  it("only revalidates the current published demo binding", () => {
    expect(isCurrentPublishedDemoBinding("PUBLISHED", 2, 2, true)).toBe(true);
    expect(isCurrentPublishedDemoBinding("PUBLISHED", 2, 2, false)).toBe(false);
    expect(isCurrentPublishedDemoBinding("PUBLISHED", 1, 2, true)).toBe(false);
    expect(isCurrentPublishedDemoBinding("RETIRED", 2, 2, true)).toBe(false);
  });
  it("preserves active onboarding only for successful current demo revalidation", () => {
    expect(preservesDemoPilotOnboarding(true, "VALID", "PILOT_ACTIVE", "ACTIVE")).toBe(true);
    expect(preservesDemoPilotOnboarding(false, "VALID", "PILOT_ACTIVE", "ACTIVE")).toBe(false);
    expect(preservesDemoPilotOnboarding(true, "INVALID", "PILOT_ACTIVE", "ACTIVE")).toBe(false);
    expect(preservesDemoPilotOnboarding(true, "VALID", "SHADOW", "ACTIVE")).toBe(false);
    expect(preservesDemoPilotOnboarding(true, "VALID", "PILOT_ACTIVE", "SUSPENDED")).toBe(false);
  });
  it("keeps the old definition unchanged and enables only create in the new one", () => {
    const operations = (
      definition:
        typeof qaValidationWorkTypeDefinitionV15 | typeof qaValidationWorkTypeDefinitionV16,
    ) =>
      definition.capabilityRequirements.find((item) => item.logicalRole === "QA_REQUEST_AUTHORITY")
        ?.operations;
    expect(operations(qaValidationWorkTypeDefinitionV15)).toContain("request.transition");
    expect(operations(qaValidationWorkTypeDefinitionV16)).toEqual(["request.create"]);
    expect(
      qaValidationWorkTypeDefinitionV15.capabilityRequirements.some(
        (item) => item.logicalRole === "DEFECT_DESTINATION",
      ),
    ).toBe(true);
    expect(
      qaValidationWorkTypeDefinitionV16.capabilityRequirements.some(
        (item) => item.logicalRole === "DEFECT_DESTINATION",
      ),
    ).toBe(false);
    expect(
      qaValidationCapabilityRequirementSetV2.requirements.some(
        (item) => item.logicalRole === "DEFECT_DESTINATION",
      ),
    ).toBe(true);
    expect(
      qaValidationCapabilityRequirementSetV3.requirements.map((item) => item.logicalRole),
    ).not.toContain("DEFECT_DESTINATION");
    expect(
      qaValidationCapabilityRequirementSetV3.requirements.some(
        (item) => item.logicalRole === "SOURCE_CONTEXT" && item.connectorType === "JIRA",
      ),
    ).toBe(true);
  });
  it("enforces the same pinned Jira connection only for a dev LABEL profile", () => {
    const entry = (id: string, version: number, strategy = "LABEL") => ({
      pin: { connectionRef: { id, version } },
      profileContent: {
        profileConfiguration: { value: { projectDiscriminatorStrategy: strategy } },
      },
    });
    const flags = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
    expect(() =>
      assertDemoJiraSourceConnection([entry("jira", 1), entry("jira", 1)] as never, flags),
    ).not.toThrow();
    for (const mismatch of [entry("other", 1), entry("jira", 2)])
      expect(() =>
        assertDemoJiraSourceConnection([entry("jira", 1), mismatch] as never, flags),
      ).toThrow("JIRA_DEMO_SOURCE_SAME_CONNECTION_REQUIRED");
    for (const missing of [
      {},
      { AWP_ENVIRONMENT: "NON_PROD" },
      { AWP_SUPERADMIN_ENVIRONMENT: "dev" },
      { AWP_ENVIRONMENT: "PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" },
    ])
      expect(() =>
        assertDemoJiraSourceConnection([entry("jira", 1), entry("other", 1)] as never, missing),
      ).not.toThrow();
    expect(() =>
      assertDemoJiraSourceConnection(
        [entry("jira", 1, "CUSTOM_FIELD"), entry("other", 1)] as never,
        flags,
      ),
    ).not.toThrow();
  });
  it("does not register or select demo data without both flags", async () => {
    const transaction = vi.fn();
    for (const env of [
      {},
      { AWP_ENVIRONMENT: "NON_PROD" },
      { AWP_SUPERADMIN_ENVIRONMENT: "dev" },
      { AWP_ENVIRONMENT: "PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" },
    ]) {
      await expect(
        activateQaDemoCreateOnly({ transaction } as never, "workspace", env),
      ).rejects.toThrow("QA_DEMO_CREATE_ONLY_ENVIRONMENT_REQUIRED");
    }
    expect(transaction).not.toHaveBeenCalled();
    for (const env of [
      { AWP_ENVIRONMENT: "", AWP_SUPERADMIN_ENVIRONMENT: "" },
      { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "" },
      { AWP_ENVIRONMENT: "", AWP_SUPERADMIN_ENVIRONMENT: "dev" },
      { AWP_ENVIRONMENT: "PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" },
    ]) {
      vi.stubEnv("AWP_ENVIRONMENT", env.AWP_ENVIRONMENT);
      vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", env.AWP_SUPERADMIN_ENVIRONMENT);
      expect(
        resolveQaCapabilityRequirementSet(qaValidationCapabilityRequirementSetV3.ref),
      ).toBeUndefined();
      expect(resolveQaCapabilityRequirementSet(qaValidationCapabilityRequirementSetV2.ref)).toBe(
        qaValidationCapabilityRequirementSetV2,
      );
    }
    dev();
    expect(resolveQaCapabilityRequirementSet(qaValidationCapabilityRequirementSetV3.ref)).toBe(
      qaValidationCapabilityRequirementSetV3,
    );
  });
  it("rejects CUSTOM_FIELD when the demo definition is active, but keeps other definitions unchanged", async () => {
    dev();
    const query = vi.fn(async (sql: string) =>
      sql.includes("workspace_work_types")
        ? [{ definition_version: "1.6.0" }]
        : [
            {
              content: {
                profileConfiguration: { value: { projectDiscriminatorStrategy: "CUSTOM_FIELD" } },
              },
            },
          ],
    );
    await expect(
      assertDemoBindingStrategy({ query } as never, "workspace", binding),
    ).rejects.toThrow("QA_DEMO_CUSTOM_FIELD_BINDING_FORBIDDEN");
    await expect(
      assertDemoBindingStrategy({ query } as never, "workspace", binding),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: "QA_DEMO_CUSTOM_FIELD_BINDING_FORBIDDEN" },
    });
    query.mockImplementation(async (sql: string) =>
      sql.includes("workspace_work_types")
        ? [{ definition_version: "1.6.0" }]
        : [
            {
              content: {
                profileConfiguration: { value: { projectDiscriminatorStrategy: "LABEL" } },
              },
            },
          ],
    );
    await expect(
      assertDemoBindingStrategy({ query } as never, "workspace", binding),
    ).resolves.toBeUndefined();
    query.mockResolvedValue([{ definition_version: "1.5.0" }] as never);
    await expect(
      assertDemoBindingStrategy({ query } as never, "workspace", binding),
    ).resolves.toBeUndefined();
    vi.stubEnv("AWP_ENVIRONMENT", "PROD");
    query.mockResolvedValue([{ definition_version: "1.6.0" }] as never);
    await expect(demoCreateOnlyActive({ query } as never, "workspace")).rejects.toThrow(
      "QA_DEMO_CREATE_ONLY_ENVIRONMENT_REQUIRED",
    );
  });
  it("rejects DONE before creating a transition command for LABEL but not Cloud", async () => {
    dev();
    const query = vi.fn(async () => [
      { content: { projectDiscriminatorStrategy: "LABEL", transitionMappings: [] } },
    ]);
    const scope = { workspaceId: "w", projectId: "p" };
    await expect(
      assertJiraDemoTransitionConfigured({ query } as never, scope, "work"),
    ).rejects.toThrow("JIRA_TRANSITION_NOT_CONFIGURED");
    query.mockResolvedValue([
      { content: { projectDiscriminatorStrategy: "CUSTOM_FIELD", transitionMappings: [] } },
    ] as never);
    await expect(
      assertJiraDemoTransitionConfigured({ query } as never, scope, "work"),
    ).resolves.toBeUndefined();
  });
});
