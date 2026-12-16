import { describe, expect, it } from "vitest";

import {
  devJiraNotificationVariablesSchemaRef,
  prepareDevJiraNotification,
  renderDevJiraNotification,
  validateDevJiraNotificationVariables,
} from "../../../packages/runtime-composition/src/mattermost/dev-jira-notification.ts";

const input = {
  env: {
    AWP_ENVIRONMENT: "NON_PROD",
    AWP_SUPERADMIN_ENVIRONMENT: "dev",
    AWP_DEV_MATTERMOST_ENABLED: "true",
  },
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
  jiraIssueId: "12345",
  jiraKey: "RNDB2C-123",
  jiraUrl: "https://tasks.sberdevices.ru/browse/RNDB2C-123",
};

describe("dev Jira notification", () => {
  it("uses the issue identity for deduplication and renders only the key and checked URL", () => {
    const result = prepareDevJiraNotification(input);
    expect(result.message).toBe(
      "Создана задача RNDB2C-123: https://tasks.sberdevices.ru/browse/RNDB2C-123",
    );
    expect(
      prepareDevJiraNotification({
        ...input,
        jiraKey: "RNDB2C-124",
        jiraUrl: "https://tasks.sberdevices.ru/browse/RNDB2C-124",
      }).dedupeKey,
    ).toBe(result.dedupeKey);
    expect(prepareDevJiraNotification({ ...input, jiraIssueId: "12346" }).dedupeKey).not.toBe(
      result.dedupeKey,
    );
  });

  it("denies other environments and projects", () => {
    for (const env of [{}, { AWP_ENVIRONMENT: "NON_PROD" }, { AWP_SUPERADMIN_ENVIRONMENT: "dev" }])
      expect(() => prepareDevJiraNotification({ ...input, env })).toThrow(
        "DEV_MATTERMOST_SCOPE_DENIED",
      );
    expect(() => prepareDevJiraNotification({ ...input, projectId: "other" })).toThrow(
      "DEV_MATTERMOST_SCOPE_DENIED",
    );
    expect(() => prepareDevJiraNotification({ ...input, workspaceId: "other" })).toThrow(
      "DEV_MATTERMOST_SCOPE_DENIED",
    );
  });

  it("denies invalid issue identities, keys and links", () => {
    for (const changes of [
      { jiraIssueId: "" },
      { jiraIssueId: "123\n" },
      { jiraKey: "OTHER-1" },
      { jiraUrl: "https://evil.example/browse/RNDB2C-123" },
      { jiraUrl: "https://tasks.sberdevices.ru/browse/RNDB2C-124" },
      { jiraUrl: `${input.jiraUrl}?token=secret` },
    ])
      expect(() => prepareDevJiraNotification({ ...input, ...changes })).toThrow(
        "DEV_MATTERMOST_JIRA_REFERENCE_INVALID",
      );
  });

  it("pins a strict variables schema without title, description or arbitrary URLs", () => {
    const schemaRef = devJiraNotificationVariablesSchemaRef();
    const value = {
      schemaVersion: 1,
      jiraIssueId: input.jiraIssueId,
      jiraKey: input.jiraKey,
      jiraUrl: input.jiraUrl,
    };
    expect(schemaRef.digest).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(validateDevJiraNotificationVariables(value)).toEqual(value);
    for (const extra of [{ title: "title" }, { description: "description" }, { email: "a@b.c" }, { token: "secret" }])
      expect(() => validateDevJiraNotificationVariables({ ...value, ...extra })).toThrow();
    expect(() =>
      validateDevJiraNotificationVariables({ ...value, jiraUrl: "https://other/" }),
    ).toThrow();
  });

  it("renders only the checked issue and URL for the project-channel target", () => {
    const variables = {
      schemaVersion: 1,
      jiraIssueId: input.jiraIssueId,
      jiraKey: input.jiraKey,
      jiraUrl: input.jiraUrl,
    };
    const request = {
      ...input,
      target: { kind: "PROJECT_CHANNEL", purpose: "REQUEST_STATUS" },
      variables,
    };
    const rendered = renderDevJiraNotification(request);
    expect(JSON.parse(new TextDecoder().decode(rendered.bytes))).toEqual({
      message: "Создана задача RNDB2C-123: https://tasks.sberdevices.ru/browse/RNDB2C-123",
      actions: [],
    });
    expect(() => renderDevJiraNotification({ ...request, env: {} })).toThrow(
      "DEV_MATTERMOST_SCOPE_DENIED",
    );
    expect(() => renderDevJiraNotification({ ...request, target: { kind: "DIRECT" } })).toThrow(
      "DEV_MATTERMOST_TARGET_DENIED",
    );
    expect(() =>
      renderDevJiraNotification({ ...request, variables: { ...variables, title: "secret" } }),
    ).toThrow("DEV_MATTERMOST_JIRA_REFERENCE_INVALID");
    expect(() =>
      renderDevJiraNotification({
        ...request,
        variables: { ...variables, jiraUrl: "https://tasks.sberdevices.ru/browse/RNDB2C-124" },
      }),
    ).toThrow("DEV_MATTERMOST_JIRA_REFERENCE_INVALID");
  });
});
