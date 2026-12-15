import { describe, expect, it, vi } from "vitest";

import { publishQaJiraDevMappingAndProfile } from "../../../packages/runtime-composition/src/jira/qa-jira-dev-mapping.ts";

describe("dev Jira publication", () => {
  it("publishes validated mapping before profile with its exact version and hash", async () => {
    const mapping = {
      id: "mapping",
      version: 1,
      resourceVersion: 1,
      contentHash: `sha256:${"a".repeat(64)}`,
    };
    const profile = { id: "profile", version: 1, resourceVersion: 1 };
    const mappingLifecycle = {
      createMapping: vi
        .fn<(context: unknown, content: unknown) => Promise<typeof mapping>>()
        .mockResolvedValue(mapping),
      validateMapping: vi.fn(async () => ({
        report: { status: "VALID" },
        revision: { ...mapping, resourceVersion: 2 },
      })),
      publishMapping: vi.fn(async () => mapping),
    };
    const profileLifecycle = {
      createProfile: vi
        .fn<(context: unknown, content: unknown) => Promise<typeof profile>>()
        .mockResolvedValue(profile),
      validateProfile: vi.fn(async () => ({
        report: { status: "VALID" },
        revision: { ...profile, resourceVersion: 2 },
      })),
      publishProfile: vi.fn(async () => profile),
    };
    const input = {
      context: {},
      mappingLifecycle,
      profileLifecycle,
      mapping: { mapping: { schemaRef: {}, value: { schemaVersion: 1 } } },
      profile: {
        capabilityConfigurations: [
          {
            capabilityKey: "operational-work-item",
            operations: [{ operation: "request.create" }, { operation: "request.transition" }],
          },
        ],
        profileConfiguration: { schemaRef: {}, value: {} },
      },
      authorityScopeKey: "qa.demo",
      environment: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" },
    } as never;
    await publishQaJiraDevMappingAndProfile(input);
    expect(mappingLifecycle.createMapping.mock.calls[0]![1]).toMatchObject({
      mapping: {
        value: {
          authorityScopeKey: "qa.demo",
          requestCreateFixedFields: { customfield_11002: { id: "10706" } },
        },
      },
    });
    expect(profileLifecycle.createProfile.mock.calls[0]![1]).toMatchObject({
      mappingRef: { id: "mapping", version: 1, contentHash: mapping.contentHash },
      profileConfiguration: {
        value: { project: { id: "20803" }, operations: ["request.create"], transitionMappings: [] },
      },
      capabilityConfigurations: [{ operations: [{ operation: "request.create" }] }],
    });
    expect(mappingLifecycle.publishMapping).toHaveBeenCalledBefore(profileLifecycle.createProfile);
  });
  it("refuses to publish outside the two dev flags", async () => {
    const createMapping = vi.fn();
    await expect(
      publishQaJiraDevMappingAndProfile({
        environment: { AWP_ENVIRONMENT: "NON_PROD" },
        mappingLifecycle: { createMapping },
      } as never),
    ).rejects.toThrow("JIRA_DEV_PUBLICATION_ENVIRONMENT_REQUIRED");
    expect(createMapping).not.toHaveBeenCalled();
  });
});
