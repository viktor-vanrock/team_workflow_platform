import { afterEach, describe, expect, it, vi } from "vitest";

import { MattermostTransportError } from "../../../packages/connector-mattermost/src/index.ts";
import { InMemoryDurableCommandStore } from "../../../packages/platform-core/src/commanding/connector-command.ts";
import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import { TypeOrmCommandDeliveryStore } from "../../../packages/platform-persistence-typeorm/src/command-delivery.store.ts";
import { createCorporateMattermostWorkerSteps } from "../../../packages/runtime-composition/src/mattermost/corporate-worker.ts";
import { recordDevMattermostSend } from "../../../packages/runtime-composition/src/mattermost/dev-notification-diagnostic.ts";
import { DurableMattermostNotificationLifecycle } from "../../../packages/runtime-composition/src/mattermost/notification-worker.ts";
import { generateDevMattermostMembershipEvidence } from "../../../tools/deploy/dev-mattermost-membership-evidence.mts";
import { generateDevMattermostProfile } from "../../../tools/deploy/dev-mattermost-profile.mts";

afterEach(() => vi.restoreAllMocks());
describe("corporate Mattermost worker", () => {
  const environment = {
    profile: "non-local",
    environmentScope: "NON_PROD",
    deployment: { workspaceId: "workspace", projectIds: ["project"] },
  };
  it("sends only the validated dev Jira notification through the guarded delivery path", async () => {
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
    const bindingRef = { id: "binding", version: 1 };
    const command = {
      ...InMemoryDurableCommandStore.readyFixture().command(),
      workspaceId,
      projectId,
      bindingRef,
      profileRef,
      target: { kind: "PROJECT_CHANNEL", purpose: "REQUEST_STATUS" },
      dataClassificationKey: "INTERNAL",
      recoveryPolicy: "NONE_AMBIGUOUS",
      payload: {
        template: "DEV_JIRA_CREATED",
        variables: {
          schemaVersion: 1,
          jiraIssueId: "12345",
          jiraKey: "RNDB2C-123",
          jiraUrl: "https://tasks.sberdevices.ru/browse/RNDB2C-123",
        },
      },
      capability: {
        key: "messaging.notify",
        operation: "notification.send",
        exactContractVersion: "1.0.0",
      },
      executionLeaseExpiresAt: new Date("2099-01-01T00:00:00Z"),
    };
    const source = {
      isInitialized: true,
      manager: {},
      query: vi.fn(async () => [{ content, content_hash: profileRef.contentHash }]),
    };
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "claim").mockResolvedValue([
      { outbox: {} },
    ] as never);
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "acknowledgeEnqueued").mockResolvedValue(
      command as never,
    );
    const load = vi
      .spyOn(TypeOrmCommandDeliveryStore.prototype, "load")
      .mockResolvedValue(command as never);
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "markDispatched").mockResolvedValue(
      command as never,
    );
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "confirmWith").mockResolvedValue(
      command as never,
    );
    vi.spyOn(DurableMattermostNotificationLifecycle.prototype, "denial").mockResolvedValue(
      undefined,
    );
    const logInfo = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const post = vi.fn(async () => {
      recordDevMattermostSend("POST", "/api/v4/posts");
      return { id: "message-id" };
    });
    const guard = vi.fn();
    const verify = vi.fn(async () => true);
    const worker = createCorporateMattermostWorkerSteps({
      source,
      environment: {
        profile: "non-local",
        environmentScope: "NON_PROD",
        deployment: { workspaceId, projectIds: [projectId] },
      },
      env,
      grants: [
        {
          binding: {
            provider: "MATTERMOST",
            workspaceId,
            projectId,
            ref: { id: "runtime-binding" },
            profileRef,
          },
          integrationBindingRef: bindingRef,
        },
      ],
      factories: { mattermost: () => ({ post }) },
      commands: {
        guard: { assertCommandAllowed: guard },
        run: async (_command: unknown, fn: () => Promise<unknown>) => await fn(),
      },
      authority: { revalidate: vi.fn(async () => ({})) },
      templates: { verify },
    } as never);
    await worker.dispatcher.run();
    expect(await worker.commands.run()).toBe(1);
    expect(guard).toHaveBeenCalled();
    expect(verify).toHaveBeenCalled();
    expect(post).toHaveBeenCalledOnce();
    expect(logInfo).toHaveBeenCalledWith(
      "DEV_MM_NOTIFY stage=PICKED code=OK httpStatus=0 draftSuffix=--------",
    );
    expect(logInfo).toHaveBeenCalledWith(
      "DEV_MM_NOTIFY stage=POST_SENT code=STARTED httpStatus=0 draftSuffix=--------",
    );
    expect(logInfo).toHaveBeenCalledWith(
      "DEV_MM_NOTIFY stage=DELIVERED code=OK httpStatus=0 draftSuffix=--------",
    );
    expect(post).toHaveBeenCalledWith(
      "/api/v4/posts",
      expect.objectContaining({
        channel_id: channelId,
        message: "Создана задача RNDB2C-123: https://tasks.sberdevices.ru/browse/RNDB2C-123",
      }),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    post.mockRejectedValueOnce(new Error("token=secret email=user@example.com"));
    await worker.dispatcher.run();
    expect(await worker.commands.run()).toBe(0);
    expect(logInfo).toHaveBeenCalledWith(
      "DEV_MM_NOTIFY stage=POST_FAILED code=OTHER httpStatus=0 draftSuffix=--------",
    );
    expect(log).not.toHaveBeenCalled();
    post.mockRejectedValueOnce(new MattermostTransportError("MATTERMOST_HTTP_403", 403));
    await worker.dispatcher.run();
    expect(await worker.commands.run()).toBe(0);
    expect(logInfo).toHaveBeenCalledWith(
      "DEV_MM_NOTIFY stage=POST_FAILED code=HTTP_403 httpStatus=403 draftSuffix=--------",
    );
    const intentId = `notification:${"a".repeat(32)}`;
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "recoverExpired").mockResolvedValue([]);
    load.mockResolvedValue({
      ...command,
      source: { notificationIntentId: intentId },
      effectInvocationStartedAt: new Date(),
    } as never);
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "fail").mockResolvedValue(command as never);
    source.query.mockResolvedValueOnce([
      { workspace_id: workspaceId, project_id: projectId, id: command.id },
    ] as never);
    expect(await worker.recovery.run()).toBe(1);
    expect(log).toHaveBeenCalledExactlyOnceWith("code=MATTERMOST_DELIVERY_AMBIGUOUS");
    expect(post).toHaveBeenCalledTimes(3);
  });
  it("rejects missing actor authorization and non-dev profiles", () => {
    const source = { isInitialized: true };
    expect(() => createCorporateMattermostWorkerSteps({ source, environment } as never)).toThrow(
      "CORPORATE_MATTERMOST_WORKER_REQUIRED",
    );
    expect(() =>
      createCorporateMattermostWorkerSteps({
        source,
        environment: { ...environment, environmentScope: "PLATFORM_PROD" },
        authority: { revalidate: vi.fn() },
      } as never),
    ).toThrow("CORPORATE_MATTERMOST_WORKER_REQUIRED");
  });
  it("does not dispatch or send after authorization is revoked", async () => {
    const fixture = InMemoryDurableCommandStore.readyFixture().command();
    const command = {
      ...fixture,
      workspaceId: "workspace",
      projectId: "project",
      capability: {
        ...fixture.capability,
        key: "messaging.notify",
        operation: "notification.send",
        exactContractVersion: "1.0.0",
      },
    };
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "claim").mockResolvedValue([
      { outbox: {} },
    ] as never);
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "acknowledgeEnqueued").mockResolvedValue(
      command,
    );
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "load").mockResolvedValue(command);
    vi.spyOn(DurableMattermostNotificationLifecycle.prototype, "denial").mockResolvedValue(
      undefined,
    );
    const dispatched = vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "markDispatched");
    const factories = { mattermost: vi.fn() };
    const worker = createCorporateMattermostWorkerSteps({
      source: { isInitialized: true, manager: {} },
      environment,
      factories,
      grants: [],
      commands: { guard: { assertCommandAllowed: vi.fn() } },
      authority: {
        revalidate: async () => {
          throw new Error("REVOKED");
        },
      },
      templates: { verify: async () => false },
    } as never);
    await worker.dispatcher.run();
    await worker.commands.run();
    expect(dispatched).not.toHaveBeenCalled();
    expect(factories.mattermost).not.toHaveBeenCalled();
  });
  it("marks an uncertain send ambiguous without issuing a second post", async () => {
    const command = {
      ...InMemoryDurableCommandStore.readyFixture().command(),
      workspaceId: "workspace",
      projectId: "project",
      recoveryPolicy: "NONE_AMBIGUOUS" as const,
      effectInvocationStartedAt: new Date("2026-01-01T00:00:00Z"),
      executionLeaseExpiresAt: new Date("2099-01-01T00:00:00Z"),
      attemptCount: 2,
    };
    const source = {
      isInitialized: true,
      query: vi.fn(async () => [
        { workspace_id: "workspace", project_id: "project", id: command.id },
      ]),
    };
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "recoverExpired").mockResolvedValue([]);
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "load").mockResolvedValue(command);
    const fail = vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "fail").mockResolvedValue(command);
    const factories = { mattermost: vi.fn() };
    const worker = createCorporateMattermostWorkerSteps({
      source,
      environment,
      factories,
      grants: [],
      commands: {},
      authority: { revalidate: vi.fn() },
      templates: { verify: async () => false },
    } as never);
    expect(await worker.recovery.run()).toBe(1);
    expect(fail).toHaveBeenCalledWith(
      expect.anything(),
      "MATTERMOST_DELIVERY_AMBIGUOUS_LOOKUP_UNSUPPORTED",
      expect.any(Date),
      expect.any(Function),
    );
    expect(factories.mattermost).not.toHaveBeenCalled();
  });
  it("reports a recovered dev ambiguity without leaking provider content", async () => {
    const env = {
      AWP_ENVIRONMENT: "NON_PROD",
      AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_DEV_MATTERMOST_ENABLED: "true",
    };
    const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
    const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const intentId = `notification:${"a".repeat(32)}`;
    const command = {
      ...InMemoryDurableCommandStore.readyFixture().command(),
      workspaceId,
      projectId,
      recoveryPolicy: "NONE_AMBIGUOUS" as const,
      effectInvocationStartedAt: new Date("2026-01-01T00:00:00Z"),
      source: { notificationIntentId: intentId },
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
    const source = {
      isInitialized: true,
      query: vi.fn(async () => [
        { workspace_id: workspaceId, project_id: projectId, id: command.id },
      ]),
    };
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "recoverExpired").mockResolvedValue([]);
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "load").mockResolvedValue(command as never);
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "fail").mockResolvedValue(command as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const worker = createCorporateMattermostWorkerSteps({
      source,
      env,
      environment: {
        profile: "non-local",
        environmentScope: "NON_PROD",
        deployment: { workspaceId, projectIds: [projectId] },
      },
      grants: [],
      factories: {},
      commands: {},
      authority: { revalidate: vi.fn() },
      templates: { verify: vi.fn() },
    } as never);
    expect(await worker.recovery.run()).toBe(1);
    expect(log).toHaveBeenCalledExactlyOnceWith("code=MATTERMOST_DELIVERY_AMBIGUOUS");
  });
  it("leaves lookup-required commands pending without a provider lookup", async () => {
    const command = {
      ...InMemoryDurableCommandStore.readyFixture().command(),
      recoveryPolicy: "LOOKUP_REQUIRED" as const,
      effectInvocationStartedAt: new Date("2026-01-01T00:00:00Z"),
    };
    const source = {
      isInitialized: true,
      query: vi.fn(async () => [
        { workspace_id: "workspace", project_id: "project", id: command.id },
      ]),
    };
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "recoverExpired").mockResolvedValue([]);
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "load").mockResolvedValue(command);
    const fail = vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "fail");
    const worker = createCorporateMattermostWorkerSteps({
      source,
      environment,
      grants: [],
      factories: {},
      commands: {},
      authority: { revalidate: vi.fn() },
      templates: { verify: async () => false },
    } as never);
    expect(await worker.recovery.run()).toBe(0);
    expect(fail).not.toHaveBeenCalled();
  });
});
