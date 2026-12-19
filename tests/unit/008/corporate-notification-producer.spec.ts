import { afterEach, describe, expect, it, vi } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import {
  CommandGateway,
  DenyByDefaultAuthorizationPolicy,
  NotificationIntentAggregate,
  pilotContentHash,
} from "../../../packages/platform-core/src/index.ts";
import {
  PilotCommandAdmissionRepository,
  TypeOrmCommandRepository,
  TypeOrmNotificationIntentRepository,
  TypeOrmScopedAccessRepository,
} from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { createCorporateQaNotificationProducer } from "../../../packages/runtime-composition/src/mattermost/corporate-notification-producer.ts";
import { generateDevMattermostMembershipEvidence } from "../../../tools/deploy/dev-mattermost-membership-evidence.mts";
import { generateDevMattermostProfile } from "../../../tools/deploy/dev-mattermost-profile.mts";

afterEach(() => vi.restoreAllMocks());

describe("corporate notification producer", () => {
  const environment = {
    profile: "non-local",
    environmentScope: "NON_PROD",
    deployment: { workspaceId: "workspace", projectIds: ["project"] },
  };
  it("requires a live pilot guard and the non-production deployment", () => {
    expect(() =>
      createCorporateQaNotificationProducer({
        source: { isInitialized: true },
        environment,
        guard: {},
      } as never),
    ).toThrow("CORPORATE_NOTIFICATION_PRODUCER_REQUIRED");
  });
  it("scans only deployment projects and does nothing with an empty inbox", async () => {
    const query = vi.fn<(sql: string, params: readonly unknown[]) => Promise<unknown[]>>(
      async () => [],
    );
    const source = {
      isInitialized: true,
      transaction: async (_level: string, work: (manager: unknown) => Promise<unknown>) =>
        await work({ query }),
    };
    const producer = createCorporateQaNotificationProducer({
      source,
      environment,
      grants: [],
      guard: { assertCommandAllowed: vi.fn() },
    } as never);
    expect(await producer.run()).toBe(0);
    expect(query.mock.calls[0]?.[0]).toContain("e.project_id=ANY($2::uuid[])");
    expect(query.mock.calls[0]?.[1]).toEqual(["workspace", ["project"]]);
  });
  it("rejects a forged event before looking up recipients or creating a command", async () => {
    const query = vi.fn(async () => [
      {
        id: "event",
        workspace_id: "workspace",
        project_id: "project",
        envelope_hash: "forged",
        envelope: {
          workspaceId: "workspace",
          projectId: "project",
          eventType: "qa.request.accepted",
          payload: { workItemId: "work" },
        },
      },
    ]);
    const source = {
      isInitialized: true,
      transaction: async (_level: string, work: (manager: unknown) => Promise<unknown>) =>
        await work({ query }),
    };
    const producer = createCorporateQaNotificationProducer({
      source,
      environment,
      grants: [],
      guard: { assertCommandAllowed: vi.fn() },
    } as never);
    await expect(producer.run()).rejects.toThrow("CORPORATE_NOTIFICATION_EVENT_INVALID");
    expect(query).toHaveBeenCalledTimes(1);
  });
  it.each(["AWP_ENVIRONMENT", "AWP_SUPERADMIN_ENVIRONMENT", "AWP_DEV_MATTERMOST_ENABLED"])(
    "does not skip malformed events when %s is disabled",
    async (disabled) => {
      const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
      const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
      const env: Record<string, string> = {
        AWP_ENVIRONMENT: "NON_PROD",
        AWP_SUPERADMIN_ENVIRONMENT: "dev",
        AWP_DEV_MATTERMOST_ENABLED: "true",
      };
      env[disabled] = "";
      const query = vi.fn(async () => [
        {
          id: "event",
          workspace_id: workspaceId,
          project_id: projectId,
          envelope: {},
          created_at: new Date(Date.now() - 901_000),
        },
      ]);
      const source = {
        isInitialized: true,
        transaction: async (_level: string, work: (manager: unknown) => Promise<unknown>) =>
          await work({ query }),
      };
      const producer = createCorporateQaNotificationProducer({
        source,
        env,
        environment: {
          profile: "non-local",
          environmentScope: "NON_PROD",
          deployment: { workspaceId, projectIds: [projectId] },
        },
        grants: [],
        guard: { assertCommandAllowed: vi.fn() },
      } as never);
      await expect(producer.run()).rejects.toThrow("CORPORATE_NOTIFICATION_EVENT_INVALID");
      expect(query).toHaveBeenCalledTimes(1);
    },
  );
  it("uses the confirmed Jira binding identity for a scoped demo notification", async () => {
    const env = {
      AWP_ENVIRONMENT: "NON_PROD",
      AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_DEV_MATTERMOST_ENABLED: "true",
    };
    const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
    const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const channelId = "knqa7tsun7fht8stxzh6zifa9o";
    const evidence = generateDevMattermostMembershipEvidence({
      env,
      workspaceId,
      projectId,
      channelId,
      recordedAt: "2026-12-16T00:00:00.000Z",
    });
    const profile = generateDevMattermostProfile({
      env,
      workspaceId,
      projectId,
      channelId,
      evidence,
      activeAliases: [],
      connectionRef: { id: "connection", version: 1, digest: `sha256:${"a".repeat(64)}` },
    });
    const content = { profileConfiguration: { value: profile } };
    const profileRef = { id: "profile", version: 1, contentHash: pilotContentHash(content) };
    const envelope = {
      workspaceId,
      projectId,
      eventType: "qa.request.accepted",
      payload: { workItemId: "c1e6a897-7cbd-4f15-b8c6-25afdc613f42" },
    };
    const parent = {
      id: "parent",
      actor: { kind: "HUMAN", principalId: "person" },
      source: { intakeDraftId: "draft", confirmationVersion: 1 },
      bindingRef: { id: "jira-binding", version: 1 },
    };
    const pending = [
      {
        id: "expired",
        workspace_id: workspaceId,
        project_id: projectId,
        envelope,
        envelope_hash: sha256(envelope),
        created_at: new Date(Date.now() - 901_000),
      },
      {
        id: "invalid",
        workspace_id: workspaceId,
        project_id: projectId,
        envelope,
        envelope_hash: "forged",
        created_at: new Date(),
      },
    ];
    const query = vi.fn(async (sql: string, parameters?: readonly unknown[]) => {
      void parameters;
      if (sql.includes("FROM event_outbox"))
        return pending.length
          ? [pending[0]]
          : [
              {
                id: "event",
                workspace_id: workspaceId,
                project_id: projectId,
                envelope,
                envelope_hash: sha256(envelope),
                created_at: new Date(),
              },
            ];
      if (sql.includes("FROM identities")) return [{ id: "service" }];
      if (sql.includes("INSERT INTO consumer_inbox") && pending.length) pending.shift();
      if (sql.includes("FROM work_items"))
        return [
          {
            created_by: "person",
            command_id: "parent",
            title: "not sent",
            classification_key: "INTERNAL",
          },
        ];
      if (sql.includes("FROM connector_profile_headers"))
        return [{ content, content_hash: profileRef.contentHash }];
      if (sql.includes("FROM operational_bindings"))
        return [{ external_entity_id: "12345", initial_external_display_key: "RNDB2C-123" }];
      return [];
    });
    let inTransaction = false;
    const logs = vi.spyOn(console, "log").mockImplementation(() => {
      expect(inTransaction).toBe(false);
    });
    const source = {
      isInitialized: true,
      transaction: async (_level: string, work: (manager: unknown) => Promise<unknown>) => {
        inTransaction = true;
        try {
          return await work({ query, queryRunner: { isTransactionActive: true } });
        } finally {
          inTransaction = false;
        }
      },
    };
    vi.spyOn(TypeOrmCommandRepository.prototype, "get").mockResolvedValue(parent as never);
    vi.spyOn(PilotCommandAdmissionRepository.prototype, "load").mockResolvedValue({} as never);
    vi.spyOn(TypeOrmScopedAccessRepository.prototype, "getProject").mockResolvedValue({
      state: "ACTIVE",
    } as never);
    vi.spyOn(TypeOrmScopedAccessRepository.prototype, "authorizationFacts").mockResolvedValue(
      {} as never,
    );
    vi.spyOn(DenyByDefaultAuthorizationPolicy.prototype, "decide").mockReturnValue({
      allowed: true,
      basis: {},
    } as never);
    const getIntent = vi
      .spyOn(TypeOrmNotificationIntentRepository.prototype, "get")
      .mockResolvedValue(undefined);
    const createIntent = vi.spyOn(NotificationIntentAggregate, "create");
    const submit = vi
      .spyOn(CommandGateway.prototype, "submit")
      .mockResolvedValue({ replayed: false } as never);
    const guard = vi.fn();
    const producer = createCorporateQaNotificationProducer({
      source,
      environment: {
        profile: "non-local",
        environmentScope: "NON_PROD",
        deployment: { workspaceId, projectIds: [projectId] },
      },
      env,
      guard: { assertCommandAllowed: guard },
      grants: [
        {
          binding: {
            provider: "JIRA",
            workspaceId,
            projectId,
            connectionRef: { id: "jira-connection" },
          },
        },
        {
          binding: { provider: "MATTERMOST", workspaceId, projectId, profileRef },
          integrationBindingRef: { id: "mm-binding", version: 1 },
        },
      ],
    } as never);
    expect(await producer.run()).toBe(1);
    expect(await producer.run()).toBe(1);
    guard.mockRejectedValueOnce(new Error("DENIED"));
    await expect(producer.run()).rejects.toThrow("DENIED");
    expect(
      query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO consumer_inbox")),
    ).toHaveLength(2);
    expect(await producer.run()).toBe(1);
    expect(
      query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO audit_events")),
    ).toHaveLength(2);
    const audits = query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO audit_events"));
    expect(audits.map(([, parameters]) => parameters?.[6])).toEqual([
      { status: "SKIPPED", code: "EXPIRED", eventId: "expired" },
      { status: "SKIPPED", code: "EVENT_INVALID", eventId: "invalid" },
    ]);
    expect(logs.mock.calls.map(([line]) => line)).toEqual([
      "DEV_MM_NOTIFY stage=INTENT_SKIPPED code=EXPIRED httpStatus=0 draftSuffix=--------",
      "DEV_MM_NOTIFY stage=INTENT_SKIPPED code=EVENT_INVALID httpStatus=0 draftSuffix=--------",
      "DEV_MM_NOTIFY stage=INTENT_CREATED code=OK httpStatus=0 draftSuffix=--------",
    ]);
    const aggregate = createIntent.mock.results[0]!.value as NotificationIntentAggregate;
    const created = aggregate.snapshot();
    getIntent.mockResolvedValue(created);
    expect(await producer.run()).toBe(1);
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        clientRequestKey: "qa-confirmed:issue:12345",
        payload: {
          template: "DEV_JIRA_CREATED",
          variables: {
            schemaVersion: 1,
            jiraIssueId: "12345",
            jiraKey: "RNDB2C-123",
            jiraUrl: "https://tasks.sberdevices.ru/browse/RNDB2C-123",
          },
        },
        recoveryPolicy: "NONE_AMBIGUOUS",
      }),
    );
    expect(
      query.mock.calls.some(([sql]) => sql.includes("acceptance_source='CREATE_READ_BACK'")),
    ).toBe(true);
  });
  it("rolls back a skip if the audit insert fails", async () => {
    const env = {
      AWP_ENVIRONMENT: "NON_PROD",
      AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_DEV_MATTERMOST_ENABLED: "true",
    };
    const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
    const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM event_outbox"))
        return [
          {
            id: "event",
            workspace_id: workspaceId,
            project_id: projectId,
            created_at: new Date(Date.now() - 901_000),
            envelope_hash: "hash",
          },
        ];
      if (sql.includes("FROM identities")) return [{ id: "service" }];
      if (sql.includes("INSERT INTO audit_events")) throw new Error("AUDIT_FAILED");
      return [];
    });
    const source = {
      isInitialized: true,
      transaction: async (_level: string, work: (manager: unknown) => Promise<unknown>) =>
        await work({ query }),
    };
    const producer = createCorporateQaNotificationProducer({
      source,
      env,
      environment: {
        profile: "non-local",
        environmentScope: "NON_PROD",
        deployment: { workspaceId, projectIds: [projectId] },
      },
      grants: [],
      guard: { assertCommandAllowed: vi.fn() },
    } as never);
    await expect(producer.run()).rejects.toThrow("AUDIT_FAILED");
    expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO consumer_inbox"))).toBe(
      false,
    );
  });
});
