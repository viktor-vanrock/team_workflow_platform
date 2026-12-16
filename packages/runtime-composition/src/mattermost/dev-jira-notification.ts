import { createHash } from "node:crypto";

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
  if (
    input.env.AWP_ENVIRONMENT !== "NON_PROD" ||
    input.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
    input.workspaceId !== "50bd3ab1-059f-418a-82e2-3e6ffb98c59c" ||
    input.projectId !== "014a1180-bd9d-4904-9b77-91e917967aaa"
  )
    throw new Error("DEV_MATTERMOST_SCOPE_DENIED");
  if (
    !/^[1-9][0-9]{0,19}$/u.test(input.jiraIssueId) ||
    !/^RNDB2C-[1-9][0-9]*$/u.test(input.jiraKey) ||
    input.jiraUrl !== `https://tasks.sberdevices.ru/browse/${input.jiraKey}`
  )
    throw new Error("DEV_MATTERMOST_JIRA_REFERENCE_INVALID");
  const issueHash = createHash("sha256").update(input.jiraIssueId).digest("hex");
  return Object.freeze({
    dedupeKey: `dev-jira-notification:${issueHash}`,
    issueKey: input.jiraKey,
    message: `Создана задача ${input.jiraKey}: ${input.jiraUrl}`,
  });
}
