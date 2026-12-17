import { describe, expect, it, vi } from "vitest";

import { ensureDevJiraConnectorGrants, ensureDevMattermostConnectorGrants } from "../../../tools/deploy/dev-bootstrap-jira-grants.mts";

const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
const input = { workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c", projectId: "014a1180-bd9d-4904-9b77-91e917967aaa", principalId: "00000000-0000-4000-8000-000000000001", actorId: "00000000-0000-4000-8000-000000000002", validUntil: "2099-01-01T00:00:00.000Z", env };
describe("demo Jira connector grants", () => {
  it.each([{...env, AWP_ENVIRONMENT: "PROD"}, {...env, AWP_SUPERADMIN_ENVIRONMENT: "prod"}])("rejects outside dev flags before accessing the database", async (denied) => {
    const query = vi.fn();
    await expect(ensureDevJiraConnectorGrants({} as never, { queryRunner: { isTransactionActive: true }, query } as never, { ...input, env: denied })).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_INVALID");
    expect(query).not.toHaveBeenCalled();
  });
  it("rejects a human recipient before grants are written", async () => {
    const query = vi.fn().mockResolvedValueOnce([
      { id: input.principalId, issuer: "urn:awp:bootstrap", subject: "dev-jira-connector", kind: "HUMAN" },
      { id: input.actorId, issuer: "urn:awp:bootstrap", subject: "dev-runtime-configuration", kind: "SERVICE" },
    ]);
    await expect(ensureDevJiraConnectorGrants({} as never, { queryRunner: { isTransactionActive: true }, query } as never, input)).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_JIRA_IDENTITY_CONFLICT");
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe("demo Mattermost connector grants", () => {
  it.each([
    { ...env },
    { ...env, AWP_ENVIRONMENT: "PROD", AWP_DEV_MATTERMOST_ENABLED: "true" },
    { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod", AWP_DEV_MATTERMOST_ENABLED: "true" },
  ])("requires every demo flag before database access", async (denied) => {
    const query = vi.fn();
    await expect(ensureDevMattermostConnectorGrants({} as never, { queryRunner: { isTransactionActive: true }, query } as never, { ...input, env: denied })).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_INVALID");
    expect(query).not.toHaveBeenCalled();
  });
  it("rejects the Jira service identity as the Mattermost connector", async () => {
    const query = vi.fn().mockResolvedValueOnce([
      { id: input.principalId, issuer: "urn:awp:bootstrap", subject: "dev-jira-connector", kind: "SERVICE" },
      { id: input.actorId, issuer: "urn:awp:bootstrap", subject: "dev-runtime-configuration", kind: "SERVICE" },
    ]);
    await expect(ensureDevMattermostConnectorGrants({} as never, { queryRunner: { isTransactionActive: true }, query } as never, { ...input, env: { ...env, AWP_DEV_MATTERMOST_ENABLED: "true" } })).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_JIRA_IDENTITY_CONFLICT");
    expect(query).toHaveBeenCalledTimes(1);
  });
});
