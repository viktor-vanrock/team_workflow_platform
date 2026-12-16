import { sha256 } from "@awp/platform-contracts";
import { NotificationIntentAggregate } from "@awp/platform-core";

import { resolveCorporateMattermostChannel } from "./corporate-channel.ts";
import {
  devJiraNotificationTemplateHash,
  devJiraNotificationTemplateRef,
  devJiraNotificationVariablesSchemaRef,
  renderDevJiraNotification,
} from "./dev-jira-notification.ts";

export function buildDevJiraNotificationIntent(
  input: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    workspaceId: string;
    projectId: string;
    draftId: string;
    confirmationVersion: number;
    notificationId: string;
    commandId: string;
    jiraIssueId: string;
    jiraKey: string;
    jiraUrl: string;
    classificationKey: string;
    profile: Readonly<Record<string, unknown>>;
    expiresAt: Date;
  }>,
) {
  if (
    !input.draftId ||
    !input.notificationId ||
    !input.commandId ||
    !Number.isSafeInteger(input.confirmationVersion) ||
    input.confirmationVersion < 1 ||
    !Number.isFinite(input.expiresAt.getTime())
  )
    throw new Error("DEV_MATTERMOST_INTENT_INVALID");
  const target = Object.freeze({ kind: "PROJECT_CHANNEL" as const, purpose: "REQUEST_STATUS" });
  resolveCorporateMattermostChannel({ ...input, target });
  const schemaRef = devJiraNotificationVariablesSchemaRef();
  const templates = input.profile.templates;
  if (!Array.isArray(templates)) throw new Error("DEV_MATTERMOST_TEMPLATE_DENIED");
  const approved = templates.filter((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const template = value as Record<string, unknown>;
    return (
      template.templateRef === devJiraNotificationTemplateRef &&
      template.templateHash === devJiraNotificationTemplateHash &&
      sha256(template.variablesSchemaRef as never) === sha256(schemaRef)
    );
  });
  if (approved.length !== 1) throw new Error("DEV_MATTERMOST_TEMPLATE_DENIED");
  const variables = Object.freeze({
    schemaVersion: 1,
    jiraIssueId: input.jiraIssueId,
    jiraKey: input.jiraKey,
    jiraUrl: input.jiraUrl,
  });
  const payload = Object.freeze({ template: "DEV_JIRA_CREATED", variables });
  const rendered = renderDevJiraNotification({ ...input, target, variables });
  const render = new TextDecoder().decode(rendered.bytes);
  const templateEvidence = Object.freeze({
    templateRef: devJiraNotificationTemplateRef,
    templateHash: devJiraNotificationTemplateHash,
    variablesSchemaRef: schemaRef,
    variablesHash: sha256(variables),
    renderHash: sha256(render),
  });
  const intent = NotificationIntentAggregate.create({
    id: input.notificationId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    dedupeKey: rendered.dedupeKey,
    sourceEventRef: `draft:${input.draftId}:confirmed:${input.confirmationVersion}`,
    target,
    payload,
    render,
    templateEvidence,
    commandId: input.commandId,
    expiresAt: input.expiresAt,
  }).snapshot();
  return Object.freeze({ intent, payload });
}
