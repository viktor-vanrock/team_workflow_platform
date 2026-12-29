export function restrictDevMmAssignTransport(transport: typeof fetch): typeof fetch {
  if (typeof transport !== "function") throw new Error("DEV_MM_ASSIGN_TRANSPORT_INVALID");
  return async (input, init) => {
    if (
      (typeof input !== "string" && !(input instanceof URL)) ||
      !init ||
      init.method !== "PUT" ||
      init.redirect !== "error" ||
      typeof init.body !== "string" ||
      init.body.length > 256
    )
      throw new Error("DEV_MM_ASSIGN_TRANSPORT_DENIED");
    let url: URL;
    let body: unknown;
    try {
      url = new URL(input);
      body = JSON.parse(init.body) as unknown;
    } catch {
      throw new Error("DEV_MM_ASSIGN_TRANSPORT_DENIED");
    }
    if (
      url.origin !== "https://tasks.sberdevices.ru" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/rest\/api\/2\/issue\/RNDB2C-[1-9][0-9]{0,15}\/assignee$/u.test(url.pathname) ||
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).join(",") !== "name" ||
      typeof (body as { name?: unknown }).name !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test((body as { name: string }).name)
    )
      throw new Error("DEV_MM_ASSIGN_TRANSPORT_DENIED");
    const headers = new Headers(init.headers);
    if (
      Array.from(headers.keys()).some((name) => name !== "content-type") ||
      headers.get("content-type") !== "application/json"
    )
      throw new Error("DEV_MM_ASSIGN_TRANSPORT_DENIED");
    return await transport(url, init);
  };
}
