import { describe, expect, it, vi } from "vitest";

import { integrationConfigurationHash } from "../../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { loadDevQaJiraRefs } from "../../../packages/runtime-composition/src/pilot/dev-qa-jira-refs.ts";

const loadPublication = vi.hoisted(() => vi.fn());
vi.mock("../../../packages/runtime-composition/src/pilot/published-deployment-references.ts", () => ({
  PublishedDeploymentReferences: class {
    async load() {
      return loadPublication();
    }
  },
}));

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
  AWP_DEV_MATTERMOST_ENABLED: "true",
};
const jira = { provider: "jira", ref: { id: "qa-jira-binding" } };
const mattermost = { provider: "mattermost", ref: { id: "qa-mattermost-binding" } };
const deployment = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectIds: ["014a1180-bd9d-4904-9b77-91e917967aaa"],
  connectorBindings: [jira, mattermost],
};

describe("dev Jira reference provider scope", () => {
  it("continues to publication validation for Jira-only and gated Jira plus Mattermost", async () => {
    loadPublication.mockRejectedValue(new Error("PUBLICATION_CHECK_REACHED"));
    for (const connectorBindings of [[jira], [jira, mattermost], [mattermost, jira]])
      await expect(
        loadDevQaJiraRefs({} as never, { ...deployment, connectorBindings } as never, env),
      ).rejects.toThrow("PUBLICATION_CHECK_REACHED");
  });

  it("selects the pinned Jira publication rather than the Mattermost publication", async () => {
    const mapping = { key: "mapping" };
    const mappingRef = {
      id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149102",
      version: 1,
      contentHash: integrationConfigurationHash("connector_mapping", mapping),
    };
    const profile = { mappingRef };
    const profileRef = {
      id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149103",
      version: 1,
      contentHash: integrationConfigurationHash("connector_profile", profile),
    };
    const bindingRef = {
      id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149104",
      version: 1,
      contentHash: `sha256:${"a".repeat(64)}`,
    };
    const connectionRef = {
      id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149101",
      version: 1,
      contentHash: `sha256:${"b".repeat(64)}`,
    };
    loadPublication.mockResolvedValue({
      publications: [
        { kind: "CONNECTOR_BINDING", ref: mattermost.ref, document: { projects: [] } },
        {
          kind: "CONNECTOR_BINDING",
          ref: jira.ref,
          document: {
            projects: [{ projectId: deployment.projectIds[0], integrationBindingRef: bindingRef, profileRef, connectionRef }],
          },
        },
      ],
    });
    const query = vi.fn().mockResolvedValueOnce([{ content: profile }]).mockResolvedValueOnce([{ content: mapping }]);
    await expect(loadDevQaJiraRefs({ query } as never, deployment as never, env)).resolves.toEqual({
      bindingRef, profileRef, mappingRef, connectionRef,
    });
    const create = { provider: "jira", ref: { id: "mm-jira-create-binding", version: 1 } };
    const qa = { ...jira, ref: { ...jira.ref, version: 1 } };
    const mm = { ...mattermost, ref: { ...mattermost.ref, version: 1 } };
    const withCreate = { ...deployment, connectorBindings: [create, qa, mm] };
    loadPublication.mockResolvedValue({ publications: [
      { kind: "CONNECTOR_BINDING", ref: create.ref, document: { projects: [] } },
      { kind: "CONNECTOR_BINDING", ref: qa.ref, document: { projects: [
        { projectId: deployment.projectIds[0], integrationBindingRef: bindingRef, profileRef, connectionRef },
      ] } },
    ] });
    query.mockResolvedValueOnce([{ content: profile }]).mockResolvedValueOnce([{ content: mapping }]);
    await expect(loadDevQaJiraRefs({ query } as never, withCreate as never,
      { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" })).resolves.toEqual({ bindingRef, profileRef, mappingRef, connectionRef });
    await expect(loadDevQaJiraRefs({} as never, withCreate as never, env))
      .rejects.toThrow("CORPORATE_QA_DEV_JIRA_REFS_INVALID");
  });

  it("denies the Mattermost binding without each required flag or outside the demo scope", async () => {
    for (const denied of [
      { ...env, AWP_ENVIRONMENT: undefined },
      { ...env, AWP_SUPERADMIN_ENVIRONMENT: undefined },
      { ...env, AWP_DEV_MATTERMOST_ENABLED: undefined },
      { ...env, AWP_QA_WITHOUT_PROVIDERS_DEV: undefined },
    ])
      await expect(loadDevQaJiraRefs({} as never, deployment as never, denied)).rejects.toThrow(
        "CORPORATE_QA_DEV_JIRA_REFS_INVALID",
      );
    for (const changed of [
      { workspaceId: "other" },
      { projectIds: ["other"] },
      { connectorBindings: [jira, { provider: "gitlab", ref: { id: "other" } }] },
    ])
      await expect(
        loadDevQaJiraRefs({} as never, { ...deployment, ...changed } as never, env),
      ).rejects.toThrow("CORPORATE_QA_DEV_JIRA_REFS_INVALID");
  });
});
