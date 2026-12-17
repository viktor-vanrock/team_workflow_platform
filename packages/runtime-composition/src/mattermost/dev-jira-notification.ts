import { createHash } from "node:crypto";

import { OfflineSchemaRegistry, sha256 } from "@awp/platform-contracts";

import { devMattermostEnabled } from "./dev-mattermost-policy.ts";

export const devJiraNotificationTemplateRef = "dev.jira.created@1";
export const devJiraNotificationTemplateHash = sha256("Создана задача {{jiraKey}}: {{jiraUrl}}");
export const devJiraNotificationVariablesSchemaId =
  "urn:awp:schemas:004:dev-jira-notification-variables:v1";
const variablesSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: devJiraNotificationVariablesSchemaId,
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "jiraIssueId", "jiraKey", "jiraUrl"],
  properties: {
    schemaVersion: { const: 1 },
    jiraIssueId: { type: "string", pattern: "^[1-9][0-9]{0,19}$" },
    jiraKey: { type: "string", pattern: "^RNDB2C-[1-9][0-9]*$", maxLength: 120 },
    jiraUrl: {
      type: "string",
      pattern: "^https://tasks\\.sberdevices\\.ru/browse/RNDB2C-[1-9][0-9]*$",
      maxLength: 160,
    },
  },
};
const variablesSchemaDigest = sha256(variablesSchema);
const variablesRegistry = new OfflineSchemaRegistry([
  {
    contributionKey: "dev-jira-notification",
    contributionOrder: 0,
    sourcePath: "packages/runtime-composition/src/mattermost/dev-jira-notification.ts",
    id: devJiraNotificationVariablesSchemaId,
    digest: variablesSchemaDigest,
    schema: variablesSchema,
  },
]);

export function devJiraNotificationVariablesSchemaRef() {
  return {
    id: devJiraNotificationVariablesSchemaId,
    version: 1,
    digest: variablesSchemaDigest,
  };
}

export function validateDevJiraNotificationVariables(value: unknown) {
  return variablesRegistry.validate({ schemaRef: devJiraNotificationVariablesSchemaRef(), value });
}

export function prepareDevJiraNotification(
  input: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    workspaceId: string;
    projectId: string;
    jiraIssueId: string;
    jiraKey: string;
    jiraUrl: string;
  }>,
): Readonly<{ dedupeKey: string; issueKey: string; message: string }> {
  if (!devMattermostEnabled(input.env, input)) throw new Error("DEV_MATTERMOST_SCOPE_DENIED");
  try {
    validateDevJiraNotificationVariables({
      schemaVersion: 1,
      jiraIssueId: input.jiraIssueId,
      jiraKey: input.jiraKey,
      jiraUrl: input.jiraUrl,
    });
  } catch {
    throw new Error("DEV_MATTERMOST_JIRA_REFERENCE_INVALID");
  }
  if (input.jiraUrl !== `https://tasks.sberdevices.ru/browse/${input.jiraKey}`)
    throw new Error("DEV_MATTERMOST_JIRA_REFERENCE_INVALID");
  const issueHash = createHash("sha256").update(input.jiraIssueId).digest("hex");
  return Object.freeze({
    dedupeKey: `dev-jira-notification:${issueHash}`,
    issueKey: input.jiraKey,
    message: `Создана задача ${input.jiraKey}: ${input.jiraUrl}`,
  });
}

export function renderDevJiraNotification(
  input: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    workspaceId: string;
    projectId: string;
    target: unknown;
    variables: unknown;
  }>,
) {
  if (!devMattermostEnabled(input.env, input)) throw new Error("DEV_MATTERMOST_SCOPE_DENIED");
  const target = input.target;
  if (
    !target ||
    typeof target !== "object" ||
    Array.isArray(target) ||
    Object.keys(target).sort().join(",") !== "kind,purpose" ||
    (target as Record<string, unknown>).kind !== "PROJECT_CHANNEL" ||
    (target as Record<string, unknown>).purpose !== "REQUEST_STATUS"
  )
    throw new Error("DEV_MATTERMOST_TARGET_DENIED");
  try {
    validateDevJiraNotificationVariables(input.variables);
  } catch {
    throw new Error("DEV_MATTERMOST_JIRA_REFERENCE_INVALID");
  }
  const variables = input.variables as { jiraIssueId: string; jiraKey: string; jiraUrl: string };
  const prepared = prepareDevJiraNotification({ ...input, ...variables });
  return Object.freeze({
    ...prepared,
    bytes: new TextEncoder().encode(JSON.stringify({ message: prepared.message, actions: [] })),
  });
}
