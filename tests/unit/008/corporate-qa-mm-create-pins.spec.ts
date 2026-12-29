import { describe, expect, it } from "vitest";

import { assertCorporateQaDeploymentPins } from "../../../apps/api/src/extensions/corporate-qa-config.ts";
import { devQaProjectId, devQaWorkspaceId } from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` as const });
const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
const bindingRef = ref("qa-project-binding");
const profileRef = ref("qa-profile");
const connectionRef = ref("connection");
const deployment = { workspaceId: devQaWorkspaceId, projectIds: [devQaProjectId], connectorBindings: [
  { provider: "jira", ref: ref("qa-jira-binding") }, { provider: "jira", ref: ref("mm-jira-create-binding") },
  { provider: "mattermost", ref: ref("qa-mattermost-binding") },
] };
const config = { readinessPins: [{ projectId: devQaProjectId, bindingRef, profileRef, connectionRef }],
  dodPins: [], defectPins: [], completionPins: [] };
const primary = { kind: "CONNECTOR_BINDING", ref: ref("qa-jira-binding"), document: { provider: "jira",
  projects: [{ projectId: devQaProjectId, integrationBindingRef: bindingRef, profileRef, connectionRef }] } };
const additional = { kind: "CONNECTOR_BINDING", ref: ref("mm-jira-create-binding"), document: { provider: "jira",
  projects: [{ projectId: devQaProjectId, integrationBindingRef: ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149107"),
    profileRef: ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149106"), connectionRef,
    connectorKey: "jira.operational-authority", endpoint: "https://tasks.sberdevices.ru" }] } };

function check(publications: unknown, enabledEnv = env, policy: unknown = deployment) {
  return () => assertCorporateQaDeploymentPins(config as never, publications as never,
    { component: "api", env: enabledEnv }, policy as never);
}

describe("corporate QA pins with Mattermost creation", () => {
  it("selects QA only with the exact approved additional dev binding", () => {
    expect(check([primary, additional])).not.toThrow();
    expect(check([primary, additional], { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "false" }))
      .toThrow("DEPLOYMENT_PINS_INVALID");
    expect(check([primary, additional], env, null)).toThrow("DEPLOYMENT_PINS_INVALID");
  });

  it("rejects substituted publications, connections, scopes and extra bindings", () => {
    expect(check([primary, { ...additional, ref: { ...additional.ref, contentHash: `sha256:${"b".repeat(64)}` } }]))
      .toThrow("DEPLOYMENT_PINS_INVALID");
    for (const change of [{ connectionRef: ref("other") }, { projectId: "other" }, { endpoint: "https://other.example" },
      { profileRef: ref("other") }, { integrationBindingRef: ref("other") }]) {
      expect(check([primary, { ...additional, document: { ...additional.document,
        projects: [{ ...additional.document.projects[0], ...change }] } }])).toThrow("DEPLOYMENT_PINS_INVALID");
    }
    expect(check([primary, additional, additional])).toThrow("DEPLOYMENT_PINS_INVALID");
    expect(check([additional])).toThrow("DEPLOYMENT_PINS_INVALID");
  });
});
