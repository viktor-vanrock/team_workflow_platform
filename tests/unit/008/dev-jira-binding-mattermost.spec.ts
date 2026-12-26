import { describe, expect, it, vi } from "vitest";

import { integrationConfigurationHash } from "../../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { assertDevJiraBinding } from "../../../packages/runtime-composition/src/pilot/dev-jira-binding.ts";

vi.mock("../../../packages/runtime-composition/src/jira/dev-mm-create-published-target.ts", () => ({
  loadDevMmCreatePublishedTarget: vi.fn().mockResolvedValue({}),
}));

const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_MATTERMOST_ENABLED: "true" };
const version = 1;
const connection = { endpoint: "https://tasks.sberdevices.ru" };
const connectionRef = { id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149101", version, contentHash: integrationConfigurationHash("connection", connection) };
const profile = { connectionRef, profileConfiguration: { value: { projectDiscriminatorStrategy: "LABEL" } },
  capabilityConfigurations: [{ capabilityKey: "operational-work-item", operations: [{ operation: "request.create" }, { operation: "request.read" }] }] };
const profileRef = { id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149103", version, contentHash: integrationConfigurationHash("connector_profile", profile) };
const binding = { entries: ["QA_REQUEST_AUTHORITY", "SOURCE_CONTEXT"].map((logicalRole) => ({ logicalRole,
  capabilityKey: "operational-work-item", exactContractVersion: "1.0.0", environmentScope: "NON_PROD", profileRef })) };
const bindingRef = { id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149104", version, contentHash: integrationConfigurationHash("project_integration_binding", binding) };
const runtimeRef = (id: string) => ({ id, version, contentHash: `sha256:${"a".repeat(64)}` });
const jira = { provider: "jira", ref: runtimeRef("qa-jira-binding") };
const mattermost = { provider: "mattermost", ref: runtimeRef("qa-mattermost-binding") };
const jiraPublication = { kind: "CONNECTOR_BINDING", ref: jira.ref, document: { provider: "jira", projects: [{ projectId,
  connectorKey: "jira.operational-authority", endpoint: connection.endpoint, integrationBindingRef: bindingRef, profileRef, connectionRef }] } };
const mmId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149204";
const mattermostPublication = { kind: "CONNECTOR_BINDING", ref: mattermost.ref, document: { provider: "mattermost", projects: [{ projectId,
  connectorKey: "mattermost.hermes-intake", endpoint: "https://mm.sberdevices.ru", integrationBindingRef: { id: mmId } }] } };
const deployment = { workspaceId, projectIds: [projectId], connectorBindings: [jira, mattermost] };

function source(heads = [{ id: bindingRef.id }, { id: mmId }]) {
  return { query: vi.fn().mockResolvedValueOnce(heads).mockResolvedValueOnce([{ binding, profile }])
    .mockResolvedValueOnce([{ content: connection, content_hash: connectionRef.contentHash }]) };
}

describe("dev Jira binding with optional Mattermost", () => {
  it("accepts exactly the two pinned demo bindings with all flags", async () => {
    await expect(assertDevJiraBinding(source() as never, deployment as never, [mattermostPublication, jiraPublication] as never, env)).resolves.toBeUndefined();
  });
  it("keeps Jira-only behavior and denies missing flags or foreign bindings", async () => {
    await expect(assertDevJiraBinding(source([{ id: bindingRef.id }]) as never, { ...deployment, connectorBindings: [jira] } as never, [jiraPublication] as never)).resolves.toBeUndefined();
    for (const flag of Object.keys(env))
      await expect(assertDevJiraBinding(source() as never, deployment as never, [jiraPublication, mattermostPublication] as never, { ...env, [flag]: undefined })).rejects.toThrow("CORPORATE_QA_DEV_JIRA_BINDING_INVALID");
    await expect(assertDevJiraBinding(source([{ id: bindingRef.id }, { id: "foreign" }]) as never, deployment as never, [jiraPublication, mattermostPublication] as never, env)).rejects.toThrow("CORPORATE_QA_DEV_JIRA_BINDING_INVALID");
  });
});

describe("dev Jira binding with Mattermost creation", () => {
  const mappingRef = { id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149105", version, contentHash: `sha256:${"b".repeat(64)}` };
  const createProfile = { ...profile, mappingRef };
  const createProfileRef = { id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149106", version,
    contentHash: integrationConfigurationHash("connector_profile", createProfile) };
  const createBinding = { entries: binding.entries.map((entry) => ({ ...entry, profileRef: createProfileRef })) };
  const createBindingRef = { id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149107", version,
    contentHash: integrationConfigurationHash("project_integration_binding", createBinding) };
  const createJira = { provider: "jira", ref: runtimeRef("mm-jira-create-binding") };
  const createPublication = { kind: "CONNECTOR_BINDING", ref: createJira.ref, document: { provider: "jira", projects: [{
    projectId, connectorKey: "jira.operational-authority", endpoint: connection.endpoint,
    integrationBindingRef: createBindingRef, profileRef: createProfileRef, connectionRef,
  }] } };
  const createDeployment = { ...deployment, connectorBindings: [createJira, mattermost, jira] };
  const createEnv = { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
  const createSource = () => source([{ id: bindingRef.id }, { id: mmId }, { id: createBindingRef.id }]);
  const publications = [createPublication, mattermostPublication, jiraPublication];

  it("accepts the pinned pair regardless of order", async () => {
    const database = createSource();
    database.query.mockResolvedValueOnce([{ binding: createBinding, profile: createProfile }]);
    await expect(assertDevJiraBinding(database as never, createDeployment as never, publications as never, createEnv)).resolves.toBeUndefined();
  });

  it("denies disabled or altered publications and current bindings", async () => {
    await expect(assertDevJiraBinding(createSource() as never, createDeployment as never, publications as never, env)).rejects.toThrow();
    const changed = { ...createPublication, document: { ...createPublication.document, projects: [{
      ...createPublication.document.projects[0], connectionRef: { ...connectionRef, contentHash: `sha256:${"c".repeat(64)}` },
    }] } };
    await expect(assertDevJiraBinding(createSource() as never, createDeployment as never,
      [changed, mattermostPublication, jiraPublication] as never, createEnv)).rejects.toThrow();
    const database = createSource();
    database.query.mockResolvedValueOnce([{ binding: { entries: [] }, profile: createProfile }]);
    await expect(assertDevJiraBinding(database as never, createDeployment as never, publications as never, createEnv)).rejects.toThrow();
  });
});
