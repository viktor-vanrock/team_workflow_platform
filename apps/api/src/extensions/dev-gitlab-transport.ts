const origin = "https://git.sberdevices.ru";
const root = "/api/v4/projects/141564/merge_requests";
const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const searchKeys = new Set(["search", "in", "state", "scope", "page", "per_page"]);
const pageKeys = new Set(["page", "per_page"]);

export function createDevGitLabTransport(
  env: NodeJS.ProcessEnv,
  scope: { workspaceId: string; projectId: string },
  transport: typeof fetch,
): typeof fetch {
  if (
    env.AWP_ENVIRONMENT !== "NON_PROD" ||
    env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
    env.AWP_DEV_GITLAB_ENABLED !== "true" ||
    scope.workspaceId !== workspaceId ||
    scope.projectId !== projectId
  )
    throw new Error("DEV_GITLAB_DENIED");

  return async (input, init = {}) => {
    if (
      typeof input !== "string" ||
      (init.method ?? "GET") !== "GET" ||
      (init.body !== undefined && init.body !== null)
    )
      throw new Error("DEV_GITLAB_DENIED");
    const match = /^https:\/\/git\.sberdevices\.ru(\/[^?#]*)(?:\?([^#]*))?$/u.exec(input);
    const path = match?.[1];
    if (
      !path ||
      path.includes("%") ||
      path.includes("//") ||
      path.includes("\\") ||
      /[\p{Cc} ]/u.test(path) ||
      path.split("/").some((segment) => segment === "." || segment === "..") ||
      !(
        path === root ||
        /^\/api\/v4\/projects\/141564\/merge_requests\/[0-9]+(?:\/(?:commits|pipelines))?$/u.test(
          path,
        )
      )
    )
      throw new Error("DEV_GITLAB_DENIED");
    const keys =
      path === root
        ? searchKeys
        : path.endsWith("/commits") || path.endsWith("/pipelines")
          ? pageKeys
          : new Set<string>();
    const params = new URLSearchParams(match[2] ?? "");
    const seen = new Set<string>();
    for (const [key, value] of params) {
      if (!keys.has(key) || seen.has(key) || value.length > 256 || /[\p{Cc}]/u.test(value))
        throw new Error("DEV_GITLAB_DENIED");
      seen.add(key);
    }
    if (init.redirect && init.redirect !== "manual") throw new Error("DEV_GITLAB_DENIED");
    const response = await transport(
      `${origin}${path}${match[2] === undefined ? "" : `?${match[2]}`}`,
      {
        ...init,
        method: "GET",
        redirect: "manual",
      },
    );
    if (response.status >= 300 && response.status < 400)
      throw new Error("DEV_GITLAB_REDIRECT_DENIED");
    return response;
  };
}
