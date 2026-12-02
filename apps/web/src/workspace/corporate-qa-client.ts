export class CorporateQaClientError extends Error {
  constructor(readonly code: "LOGIN_REQUIRED" | "ACCESS_DENIED" | "UNAVAILABLE") {
    super(
      code === "ACCESS_DENIED"
        ? "Нет доступа к этому действию. Обратитесь к администратору."
        : code === "LOGIN_REQUIRED"
          ? "Сессия закончилась. Войдите снова."
          : "Сервис QA недоступен. Повторите попытку позже.",
    );
  }
}

/** Server decisions remain authoritative; permissions are only UI hints. */
export class CorporateQaClient {
  private loginRequested = false;
  constructor(
    private readonly csrfToken: () => string | undefined,
    private readonly onLoginRequired: () => void,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
  ) {}

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    if (!path.startsWith("/") || path.startsWith("//"))
      throw new CorporateQaClientError("UNAVAILABLE");
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    headers.delete("authorization");
    headers.delete("x-csrf-token");
    if (method !== "GET" && method !== "HEAD") {
      const csrf = this.csrfToken();
      if (!csrf) {
        this.requireLogin();
        throw new CorporateQaClientError("LOGIN_REQUIRED");
      }
      headers.set("x-csrf-token", csrf);
    }
    let response: Response;
    try {
      response = await this.fetcher(path, {
        ...init,
        headers,
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
      });
    } catch {
      throw new CorporateQaClientError("UNAVAILABLE");
    }
    if (response.status === 401) {
      this.requireLogin();
      throw new CorporateQaClientError("LOGIN_REQUIRED");
    }
    if (response.status === 403) throw new CorporateQaClientError("ACCESS_DENIED");
    if (!response.ok && response.status !== 409) throw new CorporateQaClientError("UNAVAILABLE");
    return response;
  }

  private requireLogin() {
    if (!this.loginRequested) {
      this.loginRequested = true;
      this.onLoginRequired();
    }
  }

  async projects(workspaceId: string) {
    const base = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`;
    const projects: { projectId: string; projectKey: string; permissions: string[] }[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const query = new URLSearchParams({ limit: "100", ...(cursor ? { cursor } : {}) });
      const body = (await (await this.request(`${base}?${query}`)).json()) as {
        items: { id: string; key: string }[];
        nextCursor?: string;
      };
      for (const item of body.items) {
        const rights = (await (
          await this.request(`${base}/${encodeURIComponent(item.id)}/qa-permissions`)
        ).json()) as { projectId: string; permissions: string[] };
        if (rights.projectId !== item.id || !Array.isArray(rights.permissions))
          throw new CorporateQaClientError("UNAVAILABLE");
        projects.push({
          projectId: item.id,
          projectKey: item.key,
          permissions: rights.permissions,
        });
      }
      cursor = body.nextCursor;
      if (cursor && seen.has(cursor)) throw new CorporateQaClientError("UNAVAILABLE");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return projects;
  }
}
