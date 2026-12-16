import { describe, expect, it } from "vitest";

import { buildDevJiraNotificationIntent } from "../../../packages/runtime-composition/src/mattermost/dev-jira-notification-intent.ts";
import { generateDevMattermostMembershipEvidence } from "../../../tools/deploy/dev-mattermost-membership-evidence.mts";
import { generateDevMattermostProfile } from "../../../tools/deploy/dev-mattermost-profile.mts";

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
};
const scope = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
  channelId: "knqa7tsun7fht8stxzh6zifa9o",
};
const evidence = generateDevMattermostMembershipEvidence({
  env,
  ...scope,
  recordedAt: "2026-12-16T00:00:00.000Z",
});
const profile = generateDevMattermostProfile({
  env,
  ...scope,
  evidence,
  activeAliases: [],
  connectionRef: { id: "connection", version: 1, digest: `sha256:${"a".repeat(64)}` },
});
const input = {
  env,
  ...scope,
  draftId: "draft",
  confirmationVersion: 1,
  notificationId: "intent",
  commandId: "command",
  jiraIssueId: "12345",
  jiraKey: "RNDB2C-123",
  jiraUrl: "https://tasks.sberdevices.ru/browse/RNDB2C-123",
  classificationKey: "INTERNAL",
  profile,
  expiresAt: new Date("2099-01-01T00:00:00Z"),
};

describe("dev Jira notification intent", () => {
  it("deduplicates by Jira identity and commits exact safe content", () => {
    const first = buildDevJiraNotificationIntent(input);
    const replay = buildDevJiraNotificationIntent({
      ...input,
      draftId: "another",
      confirmationVersion: 2,
    });
    expect(first.intent.dedupeKey).toBe(replay.intent.dedupeKey);
    expect(first.intent.dedupeKey).not.toBe(
      buildDevJiraNotificationIntent({ ...input, jiraIssueId: "12346" }).intent.dedupeKey,
    );
    expect(first.payload).toEqual({
      template: "DEV_JIRA_CREATED",
      variables: {
        schemaVersion: 1,
        jiraIssueId: "12345",
        jiraKey: "RNDB2C-123",
        jiraUrl: "https://tasks.sberdevices.ru/browse/RNDB2C-123",
      },
    });
    expect(JSON.stringify(first)).not.toContain("title");
  });
  it("rejects missing flags, other projects, incorrect URLs and template drift", () => {
    for (const flag of Object.keys(env))
      expect(() =>
        buildDevJiraNotificationIntent({ ...input, env: { ...env, [flag]: undefined } }),
      ).toThrow();
    expect(() => buildDevJiraNotificationIntent({ ...input, projectId: "other" })).toThrow();
    expect(() => buildDevJiraNotificationIntent({ ...input, jiraUrl: "https://other/" })).toThrow();
    expect(() =>
      buildDevJiraNotificationIntent({ ...input, profile: { ...profile, templates: [] } }),
    ).toThrow();
  });
});
