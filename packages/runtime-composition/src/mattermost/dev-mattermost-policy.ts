import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";

export const devMattermostChannelId = "knqa7tsun7fht8stxzh6zifa9o";
export const devMattermostCredentialField = "MATTERMOST_BOT_TOKEN";

export function devMattermostEnabled(
  env: Readonly<Record<string, string | undefined>>,
  scope: Readonly<{ workspaceId: string; projectId: string }>,
): boolean {
  return (
    env.AWP_ENVIRONMENT === "NON_PROD" &&
    env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
    env.AWP_DEV_MATTERMOST_ENABLED === "true" &&
    scope.workspaceId === devQaWorkspaceId &&
    scope.projectId === devQaProjectId
  );
}

export function devMattermostEndpoint() {
  return {
    origin: "https://mm.sberdevices.ru",
    addressRanges: ["172.20.10.109/32"],
    routes: [{ path: "/api/v4/posts", match: "EXACT" as const, methods: ["POST"], queryKeys: [] }],
  };
}
