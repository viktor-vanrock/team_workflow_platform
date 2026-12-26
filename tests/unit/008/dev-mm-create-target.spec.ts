import { expect, it } from "vitest";

import { designContractRegistry } from "../../../packages/platform-contracts/src/index.ts";
import { readDevMmCreateTarget } from "../../../packages/runtime-composition/src/jira/dev-mm-create-target.ts";
import { devJiraMapping, devMmJiraCreateMapping, devMmJiraCreateProfile } from "../../../tools/deploy/dev-jira-configuration.mts";

function fixture() {
  return {
    profile: { profileConfiguration: { value: { project: { id: "123", name: "TEST" },
      issueType: { id: "456" }, markerProjectKey: "TEST" } } },
    mapping: { mapping: { value: { outputFieldAllowlist: ["summary", "description", "priority", "assignee", "labels", "customfield_123"],
      requestCreateFixedFields: { customfield_123: { id: "42" }, labels: ["awp"] } } } },
  };
}

it("reads project, issue type and configured mandatory custom fields without hardcoded targets", () => {
  expect(readDevMmCreateTarget(fixture())).toEqual({ projectId: "123", projectKey: "TEST", issueTypeId: "456",
    requiredLabel: "awp", fixedFields: { customfield_123: { id: "42" } } });
});

it("accepts a required label within the existing published mapping schema", () => {
  const mapping = devJiraMapping();
  const value = mapping.mapping.value as Record<string, unknown>;
  const createMapping = { ...mapping.mapping, value: { ...value,
    outputFieldAllowlist: ["summary", "description", "priority", "assignee", "labels", "customfield_11002"],
    requestCreateFixedFields: { customfield_11002: { id: "10706" }, labels: ["awp"] } } };
  expect(() => designContractRegistry.validate(createMapping as never)).not.toThrow();
  expect(readDevMmCreateTarget({ profile: fixture().profile, mapping: { mapping: createMapping } }))
    .toMatchObject({ requiredLabel: "awp", fixedFields: { customfield_11002: { id: "10706" } } });
});

it("builds a separate create configuration from the existing target without changing QA mapping", () => {
  const original = devJiraMapping();
  const mapping = devMmJiraCreateMapping();
  const ref = { id: "mapping", version: 1, contentHash: `sha256:${"a".repeat(64)}` as const };
  const profile = devMmJiraCreateProfile({ mapping: ref, jql: ref, transitionInput: ref,
    safetyEvidence: ref, riskAcceptance: ref });
  expect(mapping.key).not.toBe(original.key);
  expect(profile.key).toBe("dev-mm-jira-create-profile");
  expect(profile.mappingRef).toEqual(ref);
  expect(() => designContractRegistry.validate(mapping.mapping)).not.toThrow();
  expect(() => designContractRegistry.validate(profile.profileConfiguration!)).not.toThrow();
  expect(readDevMmCreateTarget({ profile, mapping })).toMatchObject({
    projectKey: "RNDB2C", requiredLabel: "awp", fixedFields: { customfield_11002: { id: "10706" } },
  });
  expect(devJiraMapping()).toEqual(original);
  expect((original.mapping.value as { requestCreateFixedFields: unknown }).requestCreateFixedFields)
    .toEqual({ customfield_11002: { id: "10706" } });
});

it("rejects mismatched targets and fields outside the published mapping allowlist", () => {
  const wrongProject = fixture();
  wrongProject.profile.profileConfiguration.value.markerProjectKey = "OTHER";
  const deniedField = fixture();
  deniedField.mapping.mapping.value.outputFieldAllowlist = ["summary", "description", "priority", "assignee", "labels"];
  const deniedPriority = fixture();
  deniedPriority.mapping.mapping.value.outputFieldAllowlist = deniedPriority.mapping.mapping.value.outputFieldAllowlist.filter((field) => field !== "priority");
  const missingLabel = fixture();
  missingLabel.mapping.mapping.value.requestCreateFixedFields.labels = [];
  const multipleLabels = fixture();
  multipleLabels.mapping.mapping.value.requestCreateFixedFields.labels = ["awp", "other"];
  const deniedLabels = fixture();
  deniedLabels.mapping.mapping.value.outputFieldAllowlist = deniedLabels.mapping.mapping.value.outputFieldAllowlist.filter((field) => field !== "labels");
  for (const value of [wrongProject, deniedField, deniedPriority, missingLabel, multipleLabels, deniedLabels,
    { ...fixture(), profile: {} }, { ...fixture(), mapping: {} }])
    expect(() => readDevMmCreateTarget(value)).toThrow("DEV_MM_JIRA_CREATE_TARGET_INVALID");
});
