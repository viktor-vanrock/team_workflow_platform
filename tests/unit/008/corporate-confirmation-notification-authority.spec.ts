import { afterEach, describe, expect, it, vi } from "vitest";

import { InMemoryDurableCommandStore } from "../../../packages/platform-core/src/commanding/connector-command.ts";
import { DenyByDefaultAuthorizationPolicy } from "../../../packages/platform-core/src/identity-access/authorization-policy.ts";
import { TypeOrmScopedAccessRepository } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { createCorporateQaConfirmationNotificationAuthority } from "../../../packages/runtime-composition/src/mattermost/corporate-confirmation-authority.ts";

afterEach(() => vi.restoreAllMocks());
describe("corporate notification authorization", () => {
  const environment = {
    profile: "non-local",
    environmentScope: "NON_PROD",
    deployment: { workspaceId: "workspace", projectIds: ["project"] },
  };
  const fixture = () => ({
    ...InMemoryDurableCommandStore.readyFixture().command(),
    workspaceId: "workspace",
    projectId: "project",
    actor: { kind: "HUMAN" as const, principalId: "person", issuer: "issuer", subject: "subject" },
    capability: {
      key: "messaging.notify",
      operation: "notification.send",
      exactContractVersion: "1.0.0",
      logicalRole: "PILOT_MESSAGING",
    },
    payload: {
      template: "QA_REQUEST_CONFIRMED",
      variables: { schemaVersion: 1, title: "Request" },
    },
    source: { notificationIntentId: "intent" },
    dataClassificationKey: "INTERNAL",
  });
  it("reauthorizes the same requester after verifying the confirmed request", async () => {
    const command = fixture();
    const query = vi.fn(async () => [{ title: "Request" }]);
    vi.spyOn(TypeOrmScopedAccessRepository.prototype, "getProject").mockResolvedValue({
      state: "ACTIVE",
    } as never);
    vi.spyOn(TypeOrmScopedAccessRepository.prototype, "authorizationFacts").mockResolvedValue(
      {} as never,
    );
    const basis = { kind: "PROJECT" };
    const decide = vi
      .spyOn(DenyByDefaultAuthorizationPolicy.prototype, "decide")
      .mockReturnValue({ allowed: true, basis } as never);
    const authority = createCorporateQaConfirmationNotificationAuthority(
      { isInitialized: true, query } as never,
      environment as never,
    );
    expect((await authority.revalidate(command as never)).authorizationBasis).toBe(basis);
    expect(decide.mock.calls[0]?.[0].permission).toBe("qa.request.confirm");
    expect(query.mock.calls.length).toBe(1);
  });
  it("rejects other templates and mismatched request titles", async () => {
    const command = fixture();
    const query = vi.fn(async () => [{ title: "Different" }]);
    const authority = createCorporateQaConfirmationNotificationAuthority(
      { isInitialized: true, query } as never,
      environment as never,
    );
    await expect(
      authority.revalidate({
        ...command,
        payload: { template: "DELIVERY_HEALTH", variables: {} },
      } as never),
    ).rejects.toThrow("CORPORATE_NOTIFICATION_TYPE_DENIED");
    await expect(authority.revalidate(command as never)).rejects.toThrow(
      "CORPORATE_NOTIFICATION_CONFIRMATION_REQUIRED",
    );
    await expect(
      authority.revalidate({
        ...command,
        payload: { template: "QA_REQUEST_CONFIRMED", variables: { title: "Request" } },
      } as never),
    ).rejects.toThrow("CORPORATE_NOTIFICATION_TYPE_DENIED");
    await expect(
      authority.revalidate({
        ...command,
        payload: {
          template: "QA_REQUEST_CONFIRMED",
          variables: { title: "@all\nhttps://example.com" },
        },
      } as never),
    ).rejects.toThrow("CORPORATE_NOTIFICATION_TYPE_DENIED");
  });
  it("reauthorizes demo notifications against a confirmed Jira binding and current human rights", async () => {
    const env = {
      AWP_ENVIRONMENT: "NON_PROD",
      AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_DEV_MATTERMOST_ENABLED: "true",
    };
    const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
    const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const command = {
      ...fixture(),
      workspaceId,
      projectId,
      target: { kind: "PROJECT_CHANNEL", purpose: "REQUEST_STATUS" },
      payload: {
        template: "DEV_JIRA_CREATED",
        variables: {
          schemaVersion: 1,
          jiraIssueId: "12345",
          jiraKey: "RNDB2C-123",
          jiraUrl: "https://tasks.sberdevices.ru/browse/RNDB2C-123",
        },
      },
    };
    const query = vi.fn<(sql: string, params: unknown[]) => Promise<{ allowed: number }[]>>(
      async () => [{ allowed: 1 }],
    );
    vi.spyOn(TypeOrmScopedAccessRepository.prototype, "getProject").mockResolvedValue({
      state: "ACTIVE",
    } as never);
    vi.spyOn(TypeOrmScopedAccessRepository.prototype, "authorizationFacts").mockResolvedValue(
      {} as never,
    );
    const decide = vi
      .spyOn(DenyByDefaultAuthorizationPolicy.prototype, "decide")
      .mockReturnValue({ allowed: true, basis: { kind: "PROJECT" } } as never);
    const source = { isInitialized: true, query };
    const deployment = { ...environment, deployment: { workspaceId, projectIds: [projectId] } };
    const authority = createCorporateQaConfirmationNotificationAuthority(
      source as never,
      deployment as never,
      env,
    );
    await authority.revalidate(command as never);
    expect(query.mock.calls[0]?.[0]).toContain("b.acceptance_source='CREATE_READ_BACK'");
    expect(query.mock.calls[0]?.[1].slice(-2)).toEqual(["12345", "RNDB2C-123"]);
    expect(decide.mock.calls[0]?.[0].permission).toBe("qa.request.confirm");
    for (const flag of Object.keys(env))
      await expect(
        createCorporateQaConfirmationNotificationAuthority(source as never, deployment as never, {
          ...env,
          [flag]: undefined,
        }).revalidate(command as never),
      ).rejects.toThrow("CORPORATE_NOTIFICATION_TYPE_DENIED");
    await expect(
      authority.revalidate({
        ...command,
        payload: {
          ...command.payload,
          variables: { ...command.payload.variables, jiraUrl: "https://other/" },
        },
      } as never),
    ).rejects.toThrow("CORPORATE_NOTIFICATION_TYPE_DENIED");
    decide.mockReturnValue({ allowed: false } as never);
    await expect(authority.revalidate(command as never)).rejects.toThrow(
      "CORPORATE_NOTIFICATION_AUTHORIZATION_DENIED",
    );
  });
});
