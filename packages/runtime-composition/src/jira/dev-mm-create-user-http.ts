export function createDevMmCreateUserHttp(input: { endpoint: string; transport: typeof fetch }) {
  if (input.endpoint !== "https://tasks.sberdevices.ru") throw new Error("DEV_MM_JIRA_ENDPOINT_DENIED");
  return async (login: string): Promise<boolean> => {
    if (typeof login !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(login))
      throw new Error("DEV_MM_JIRA_USER_INPUT_INVALID");
    const url = new URL("/rest/api/2/user", input.endpoint);
    url.searchParams.set("username", login);
    const response = await input.transport(url, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (response.status === 404) return false;
    if (!response.ok) throw new Error("DEV_MM_JIRA_USER_UNAVAILABLE");
    let user: unknown;
    try { user = await response.json() as unknown; }
    catch { throw new Error("DEV_MM_JIRA_USER_RESPONSE_INVALID"); }
    if (!user || typeof user !== "object" || Array.isArray(user) ||
      typeof (user as Record<string, unknown>).name !== "string" ||
      typeof (user as Record<string, unknown>).active !== "boolean")
      throw new Error("DEV_MM_JIRA_USER_RESPONSE_INVALID");
    const record = user as { name: string; active: boolean };
    return record.active && record.name === login;
  };
}
