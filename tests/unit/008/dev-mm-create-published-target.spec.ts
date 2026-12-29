import { expect, it, vi } from "vitest";

import { loadDevMmCreatePublishedTarget } from "../../../packages/runtime-composition/src/jira/dev-mm-create-published-target.ts";
import { integrationConfigurationHash } from "../../../packages/runtime-composition/src/onboarding/configuration-hash.ts";

it("accepts only hash-verified, mutually linked current publications", async () => {
  const mapping = { mapping: { value: { outputFieldAllowlist: ["summary", "description", "priority", "assignee", "labels"],
    requestCreateFixedFields: { labels: ["awp"] } } } };
  const mappingRef = { id: "22222222-2222-4222-8222-222222222222", version: 1,
    contentHash: integrationConfigurationHash("connector_mapping", mapping) as `sha256:${string}` };
  const profile = { mappingRef, profileConfiguration: { value: { project: { id: "12", name: "TEST" },
    issueType: { id: "34" }, markerProjectKey: "TEST" } } };
  const profileRef = { id: "33333333-3333-4333-8333-333333333333", version: 1,
    contentHash: integrationConfigurationHash("connector_profile", profile) as `sha256:${string}` };
  const query = vi.fn().mockResolvedValue([{ profile, mapping }]);
  const input = { source: { query } as never, workspaceId: "11111111-1111-4111-8111-111111111111",
    profileRef, mappingRef };
  expect(await loadDevMmCreatePublishedTarget(input)).toMatchObject({ projectKey: "TEST", requiredLabel: "awp" });
  query.mockResolvedValueOnce([{ profile, mapping: { ...mapping, changed: true } }]);
  await expect(loadDevMmCreatePublishedTarget(input)).rejects.toThrow("DEV_MM_CREATE_PUBLICATION_INVALID");
  query.mockResolvedValueOnce([{ profile, mapping: { mapping: { value: { ...mapping.mapping.value,
    requestCreateFixedFields: { labels: ["other"] } } } } }]);
  await expect(loadDevMmCreatePublishedTarget(input)).rejects.toThrow("DEV_MM_CREATE_PUBLICATION_INVALID");
  query.mockResolvedValueOnce([]);
  await expect(loadDevMmCreatePublishedTarget(input)).rejects.toThrow("DEV_MM_CREATE_PUBLICATION_INVALID");
});
