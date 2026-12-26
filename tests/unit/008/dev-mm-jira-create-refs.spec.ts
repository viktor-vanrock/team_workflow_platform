import { expect, it, vi } from "vitest";

import { integrationConfigurationHash } from "../../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { loadDevMmJiraCreateRefs } from "../../../packages/runtime-composition/src/pilot/dev-mm-jira-create-refs.ts";

const mocks = vi.hoisted(() => ({ load: vi.fn(), target: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/pilot/published-deployment-references.ts", () => ({
  PublishedDeploymentReferences: class { async load() { return await mocks.load(); } },
}));
vi.mock("../../../packages/runtime-composition/src/jira/dev-mm-create-published-target.ts", () => ({
  loadDevMmCreatePublishedTarget: mocks.target,
}));

it("loads only the exact published create chain sharing the QA connection", async () => {
  const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` as const });
  const mappingRef = ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149105");
  const profile = { mappingRef };
  const profileRef = { ...ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149106"),
    contentHash: integrationConfigurationHash("connector_profile", profile) as `sha256:${string}` };
  const bindingRef = ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149107");
  const connectionRef = ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149101");
  const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
  const project = { projectId, connectorKey: "jira.operational-authority", endpoint: "https://tasks.sberdevices.ru",
    integrationBindingRef: bindingRef, profileRef, connectionRef };
  const publication = { kind: "CONNECTOR_BINDING", ref: ref("mm-jira-create-binding"),
    document: { provider: "jira", projects: [project] } };
  mocks.load.mockResolvedValue({ publications: [publication] });
  mocks.target.mockResolvedValue({});
  const manager = { query: vi.fn().mockResolvedValue([{ content: profile }]) };
  const source = { transaction: vi.fn(async (_isolation: string, action: (value: typeof manager) => Promise<unknown>) => await action(manager)) };
  const deployment = { workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c", projectIds: [projectId],
    connectorBindings: [{ provider: "jira", ref: ref("qa-jira-binding") },
      { provider: "jira", ref: ref("mm-jira-create-binding") },
      { provider: "mattermost", ref: ref("qa-mattermost-binding") }] };
  const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev",
    AWP_DEV_MATTERMOST_ENABLED: "true", AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
  const input = { source: source as never, deployment: deployment as never, env,
    component: "worker" as const, qaConnectionRef: connectionRef };
  await expect(loadDevMmJiraCreateRefs(input)).resolves.toEqual({ bindingRef, profileRef, mappingRef, connectionRef });
  expect(mocks.target).toHaveBeenCalledWith(expect.objectContaining({ source: manager,
    profileRef, mappingRef, lock: true }));
  await expect(loadDevMmJiraCreateRefs({ ...input, qaConnectionRef: ref("other") })).rejects.toThrow("DEV_MM_CREATE_REFS_INVALID");
  await expect(loadDevMmJiraCreateRefs({ ...input, env: { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "false" } }))
    .rejects.toThrow("DEV_MM_CREATE_REFS_INVALID");
  mocks.load.mockResolvedValueOnce({ publications: [{ ...publication, document: { ...publication.document,
    projects: [{ ...project, profileRef: { ...profileRef, id: "other" } }] } }] });
  await expect(loadDevMmJiraCreateRefs(input)).rejects.toThrow("DEV_MM_CREATE_REFS_INVALID");
});
