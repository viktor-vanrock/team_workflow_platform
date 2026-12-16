import { afterEach, describe, expect, it, vi } from "vitest";

import { renderMattermostNotification } from "../../../packages/connector-mattermost/src/notifications/mattermost-notification.ts";
import { designContractRegistry, sha256 } from "../../../packages/platform-contracts/src/index.ts";
import { InMemoryDurableCommandStore } from "../../../packages/platform-core/src/commanding/connector-command.ts";
import {
  createCorporateMattermostTemplateAuthority,
  qaConfirmedTemplateHash,
  qaConfirmedTemplateRef,
} from "../../../packages/runtime-composition/src/mattermost/corporate-template-authority.ts";
import {
  devJiraNotificationTemplateHash,
  devJiraNotificationTemplateRef,
  devJiraNotificationVariablesSchemaRef,
  renderDevJiraNotification,
} from "../../../packages/runtime-composition/src/mattermost/dev-jira-notification.ts";

afterEach(() => vi.restoreAllMocks());
describe("corporate notification template evidence", () => {
  it("accepts the fixed Jira template only in the opted-in demo scope", async () => {
    const env = {
      AWP_ENVIRONMENT: "NON_PROD",
      AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_DEV_MATTERMOST_ENABLED: "true",
    };
    const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
    const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const target = { kind: "PROJECT_CHANNEL" as const, purpose: "REQUEST_STATUS" };
    const variables = {
      schemaVersion: 1,
      jiraIssueId: "12345",
      jiraKey: "RNDB2C-123",
      jiraUrl: "https://tasks.sberdevices.ru/browse/RNDB2C-123",
    };
    const schemaRef = devJiraNotificationVariablesSchemaRef();
    const rendered = renderDevJiraNotification({ env, workspaceId, projectId, target, variables });
    const renderHash = sha256(new TextDecoder().decode(rendered.bytes));
    const evidence = {
      templateRef: devJiraNotificationTemplateRef,
      templateHash: devJiraNotificationTemplateHash,
      variablesSchemaRef: schemaRef,
      variablesHash: sha256(variables),
      renderHash,
    };
    const command = {
      ...InMemoryDurableCommandStore.readyFixture().command(),
      workspaceId,
      projectId,
      target,
      payload: { template: "DEV_JIRA_CREATED", variables },
      source: { notificationIntentId: "intent" },
    };
    const source = {
      isInitialized: true,
      query: vi.fn(async () => [
        {
          template_evidence: evidence,
          target_hash: command.targetHash,
          payload_hash: command.payloadHash,
          render_hash: renderHash,
        },
      ]),
    };
    const profile = {
      templates: [
        {
          templateRef: devJiraNotificationTemplateRef,
          templateHash: devJiraNotificationTemplateHash,
          variablesSchemaRef: schemaRef,
        },
      ],
    };
    expect(
      await createCorporateMattermostTemplateAuthority(source as never, env).verify(
        command as never,
        profile,
      ),
    ).toBe(true);
    for (const flag of Object.keys(env))
      expect(
        await createCorporateMattermostTemplateAuthority(source as never, {
          ...env,
          [flag]: undefined,
        }).verify(command as never, profile),
      ).toBe(false);
    expect(
      await createCorporateMattermostTemplateAuthority(source as never, env).verify(
        { ...command, projectId: "other" } as never,
        profile,
      ),
    ).toBe(false);
    expect(
      await createCorporateMattermostTemplateAuthority(source as never, env).verify(
        {
          ...command,
          payload: { ...command.payload, variables: { ...variables, jiraUrl: "https://other/" } },
        } as never,
        profile,
      ),
    ).toBe(false);
  });
  it("requires exact template, validated variables and matching render hash", async () => {
    const target = { kind: "PROJECT_CHANNEL" as const, purpose: "REQUEST_STATUS" };
    const variables = { title: "Request" },
      payload = { template: "QA_REQUEST_CONFIRMED", variables };
    const schemaRef = { id: "schema", version: 1, digest: `sha256:${"a".repeat(64)}` as const };
    const renderHash = sha256(
      new TextDecoder().decode(
        renderMattermostNotification({ target, template: "QA_REQUEST_CONFIRMED", variables }).bytes,
      ),
    );
    const evidence = {
      templateRef: qaConfirmedTemplateRef,
      templateHash: qaConfirmedTemplateHash,
      variablesSchemaRef: schemaRef,
      variablesHash: sha256(variables),
      renderHash,
    };
    const command = {
      ...InMemoryDurableCommandStore.readyFixture().command(),
      target,
      payload,
      source: { notificationIntentId: "intent" },
    };
    const query = vi.fn(async () => [
      {
        template_evidence: evidence,
        target_hash: command.targetHash,
        payload_hash: command.payloadHash,
        render_hash: renderHash,
      },
    ]);
    vi.spyOn(designContractRegistry, "validate").mockReturnValue(variables);
    const authority = createCorporateMattermostTemplateAuthority({
      isInitialized: true,
      query,
    } as never);
    const profile = {
      templates: [
        {
          templateRef: qaConfirmedTemplateRef,
          templateHash: qaConfirmedTemplateHash,
          variablesSchemaRef: schemaRef,
        },
      ],
    };
    expect(await authority.verify(command as never, profile)).toBe(true);
    expect(
      await authority.verify(
        { ...command, payload: { ...payload, variables: { title: "changed" } } } as never,
        profile,
      ),
    ).toBe(false);
    query.mockResolvedValue([
      {
        template_evidence: undefined,
        target_hash: command.targetHash,
        payload_hash: command.payloadHash,
        render_hash: renderHash,
      },
    ] as never);
    expect(await authority.verify(command as never, profile)).toBe(false);
  });
});
