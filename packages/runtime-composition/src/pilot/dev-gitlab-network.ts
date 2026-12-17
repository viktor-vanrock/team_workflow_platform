import { devQaProjectId, devQaWorkspaceId } from "./dev-qa-config.ts";

export function devGitLabEnabled(
  env: NodeJS.ProcessEnv,
  scope: { workspaceId: string; projectId: string },
): boolean {
  return (
    env.AWP_ENVIRONMENT === "NON_PROD" &&
    env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
    env.AWP_DEV_GITLAB_ENABLED === "true" &&
    scope.workspaceId === devQaWorkspaceId &&
    scope.projectId === devQaProjectId
  );
}

export function devGitLabEndpoint() {
  return {
    origin: "https://git.sberdevices.ru",
    addressRanges: ["10.135.255.199/32"],
    routes: [
      {
        path: "/api/v4/projects/141564/merge_requests",
        match: "EXACT" as const,
        methods: ["GET"],
        queryKeys: ["search", "in", "state", "scope", "page", "per_page"],
      },
      {
        path: "/api/v4/projects/141564/merge_requests/",
        match: "PREFIX" as const,
        methods: ["GET"],
        queryKeys: ["page", "per_page"],
      },
    ],
  };
}
