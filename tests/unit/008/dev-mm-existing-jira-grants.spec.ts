import { expect, it } from "vitest";

import { devMmExistingJiraGrants } from "../../../apps/worker/src/dev-mm-existing-jira-grants.ts";

it("keeps existing readers on the QA Jira grant only for the exact enabled deployment", () => {
  const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` });
  const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
  const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
  const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_MATTERMOST_ENABLED: "true",
    AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
  const deployment = { workspaceId, projectIds: [projectId], connectorBindings: [
    { provider: "jira", ref: ref("qa-jira-binding") }, { provider: "jira", ref: ref("mm-jira-create-binding") },
    { provider: "mattermost", ref: ref("qa-mattermost-binding") },
  ] };
  const grant = (id: string) => ({ binding: { provider: "JIRA", ref: ref(id), workspaceId, projectId,
    connectionRef: ref("connection") } });
  const qa = grant("0f8d6676-95bd-4fc2-bda8-bf6d9f149104");
  const create = grant("0f8d6676-95bd-4fc2-bda8-bf6d9f149107");
  const mattermost = { binding: { provider: "MATTERMOST" } };
  const grants = [create, mattermost, qa];
  const input = { grants: grants as never, deployment: deployment as never, env };
  expect(devMmExistingJiraGrants(input)).toEqual([mattermost, qa]);
  expect(devMmExistingJiraGrants({ ...input, env: { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "false" } })).toBe(grants);
  expect(() => devMmExistingJiraGrants({ ...input, grants: [qa, qa, create] as never })).toThrow("DEV_MM_EXISTING_JIRA_GRANTS_INVALID");
  const changed = { ...create, binding: { ...create.binding, connectionRef: ref("different") } };
  expect(() => devMmExistingJiraGrants({ ...input, grants: [qa, changed] as never })).toThrow("DEV_MM_EXISTING_JIRA_GRANTS_INVALID");
});
