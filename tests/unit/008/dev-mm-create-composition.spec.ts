import { describe, expect, it, vi } from "vitest";

vi.mock("../../../packages/runtime-composition/src/pilot/connector-factories.ts", () => ({
  CorporateConnectorFactories: class {},
}));
vi.mock("../../../packages/runtime-composition/src/pilot/published-deployment-references.ts", () => ({
  createPublishedDeploymentStartup: () => ({}),
}));

import { createPilotNonLocalComposition } from "../../../packages/runtime-composition/src/pilot/composition.ts";

const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true", AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
const network = {};
const runtime = (provider: string, id: string) => ({ provider, ref: { id, version: 1 } });
const adapter = (provider: string, id: string, endpoint: string) => ({ binding: {
  workspaceId, projectId, provider, endpoint, mode: "CORPORATE", ref: { id },
} });
const createAdapter = adapter("JIRA", "0f8d6676-95bd-4fc2-bda8-bf6d9f149107", "https://tasks.sberdevices.ru");
const qaAdapter = adapter("JIRA", "0f8d6676-95bd-4fc2-bda8-bf6d9f149104", "https://tasks.sberdevices.ru");
const mmAdapter = adapter("MATTERMOST", "0f8d6676-95bd-4fc2-bda8-bf6d9f149204", "https://mm.sberdevices.ru");
const deployment = { workspaceId, projectIds: [projectId], compositionKey: "qa-jira-gitlab-mattermost-test",
  connectorBindings: [runtime("jira", "mm-jira-create-binding"), runtime("mattermost", "qa-mattermost-binding"),
    runtime("jira", "qa-jira-binding")],
  endpoints: [{ purpose: "jira", url: "https://tasks.sberdevices.ru" }, { purpose: "mattermost", url: "https://mm.sberdevices.ru" }] };
const environment = { profile: "non-local", environmentScope: "NON_PROD", externalNetworkMode: "allowlisted",
  composition: deployment.compositionKey, deployment };
const options = (bindings: unknown[], selectedEnv = env) => ({ component: "worker",
  startup: { network, policyValidation: { env: selectedEnv } }, connectorFactories: { network, bindings } });
const compose = (bindings: unknown[], selectedEnv = env) => createPilotNonLocalComposition(
  environment as never, { isInitialized: true } as never, options(bindings, selectedEnv) as never,
);

describe("dev Mattermost Jira adapters", () => {
  it("accepts both distinct adapters irrespective of order", () => {
    expect(() => compose([qaAdapter, mmAdapter, createAdapter])).not.toThrow();
  });
  it("rejects duplicate, unknown, or disabled Jira bindings", () => {
    expect(() => compose([qaAdapter, mmAdapter, qaAdapter])).toThrow("PILOT_NON_LOCAL_ADAPTER_BINDING_INVALID");
    expect(() => compose([qaAdapter, mmAdapter, adapter("JIRA", "foreign", "https://tasks.sberdevices.ru")]))
      .toThrow("PILOT_NON_LOCAL_ADAPTER_BINDING_INVALID");
    expect(() => compose([qaAdapter, mmAdapter, createAdapter], { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "false" }))
      .toThrow("PILOT_NON_LOCAL_ADAPTER_BINDING_INVALID");
  });
});
