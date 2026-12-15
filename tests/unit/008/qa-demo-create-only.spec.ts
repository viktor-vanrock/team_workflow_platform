import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertDemoBindingStrategy,
  demoCreateOnlyActive,
} from "../../../apps/api/src/extensions/onboarding/demo-create-only.ts";
import {
  qaValidationCapabilityRequirementSetV3,
  resolveQaCapabilityRequirementSet,
} from "../../../packages/competency-qa/src/capability-requirements-v2.ts";
import { qaValidationWorkTypeDefinitionV15 } from "../../../packages/competency-qa/src/manifest-v1.5.ts";
import { qaValidationWorkTypeDefinitionV16 } from "../../../packages/competency-qa/src/manifest-v1.6.ts";
import { activateQaDemoCreateOnly } from "../../../packages/runtime-composition/src/bootstrap/qa-demo-create-only.ts";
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
  it("keeps the old definition unchanged and enables only create in the new one", () => {
    const operations = (
      definition:
        typeof qaValidationWorkTypeDefinitionV15 | typeof qaValidationWorkTypeDefinitionV16,
    ) =>
      definition.capabilityRequirements.find((item) => item.logicalRole === "QA_REQUEST_AUTHORITY")
        ?.operations;
    expect(operations(qaValidationWorkTypeDefinitionV15)).toContain("request.transition");
    expect(operations(qaValidationWorkTypeDefinitionV16)).toEqual(["request.create"]);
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
    vi.stubEnv("AWP_ENVIRONMENT", "PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    expect(
      resolveQaCapabilityRequirementSet(qaValidationCapabilityRequirementSetV3.ref),
    ).toBeUndefined();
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
