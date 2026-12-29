import { type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http";

import type { CorporateSessionService } from "@awp/platform-runtime-nest";
import { devQaProjectId, devQaWorkspaceId } from "@awp/runtime-composition";

const id = "[a-zA-Z0-9_-]{1,128}";
const root = `/api/v1/workspaces/${id}`;
const project = `${root}/projects/${id}`;
const routes: readonly [string, RegExp][] = [
  ["POST", new RegExp(`^${project}/qa/intake$`, "u")],
  ["POST", new RegExp(`^${project}/intake-drafts/${id}/qa-confirmation$`, "u")],
  ["GET", new RegExp(`^${project}/intake-drafts/${id}/qa-status$`, "u")],
  ["GET", new RegExp(`^${project}/qa/drafts$`, "u")],
  ["GET", new RegExp(`^${project}/qa/drafts/${id}$`, "u")],
  ["POST", new RegExp(`^${project}/qa/drafts/${id}/hide$`, "u")],
  ["GET", new RegExp(`^${project}/qa/backlog(?:/${id})?$`, "u")],
  ["GET", new RegExp(`^${project}/work-items/${id}/qa/detail$`, "u")],
  ["GET", new RegExp(`^${root}/qa/queue(?:/capacity)?$`, "u")],
  ["GET", new RegExp(`^${project}/qa/queue(?:/capacity|/items/${id}(?:/sla)?)?$`, "u")],
  ["POST", new RegExp(`^${root}/qa/queue/order-overrides$`, "u")],
  ["POST", new RegExp(`^${project}/qa/queue/(?:order-overrides|items/${id}/controls)$`, "u")],
];
const requestHeaders = [
  "cookie",
  "origin",
  "sec-fetch-site",
  "x-csrf-token",
  "content-type",
  "accept",
  "if-match",
  "if-none-match",
  "idempotency-key",
];
const responseHeaders = ["content-type", "cache-control", "etag", "location", "retry-after"];
const maximumBody = 256 * 1024;
const deadlineMs = 10_000;

export function createQaProxy(
  origin: string,
  sessions: Pick<CorporateSessionService, "interactionSession">,
  env: NodeJS.ProcessEnv = process.env,
) {
  const demoProject = `/api/v1/workspaces/${devQaWorkspaceId}/projects/${devQaProjectId}`;
  const demoRoutes: readonly [string, RegExp][] = [
    ["GET", new RegExp(`^${demoProject}/onboarding$`, "u")],
    ["POST", new RegExp(`^${demoProject}/bindings/${id}/validate$`, "u")],
    ["GET", new RegExp(`^${demoProject}/pilot/health$`, "u")],
  ];
  const target = new URL(origin);
  if (
    target.protocol !== "http:" ||
    target.username ||
    target.password ||
    target.pathname !== "/" ||
    target.search ||
    target.hash
  )
    throw new Error("QA_PROXY_ORIGIN_INVALID");
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const fail = (status: number, code: string) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ code }));
    };
    const raw = req.url ?? "";
    if (!raw.startsWith("/qa-api/")) return fail(404, "QA_PROXY_ROUTE_NOT_FOUND");
    const path = raw.slice("/qa-api".length);
    const parsed = new URL(path, "http://qa-proxy.invalid");
    if (
      path.startsWith("//") ||
      parsed.origin !== "http://qa-proxy.invalid" ||
      /%|\\/u.test(parsed.pathname) ||
      (!routes.some(([method, route]) => method === req.method && route.test(parsed.pathname)) &&
        !(
          env.AWP_ENVIRONMENT === "NON_PROD" &&
          env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
          demoRoutes.some(([method, route]) => method === req.method && route.test(parsed.pathname))
        ))
    )
      return fail(404, "QA_PROXY_ROUTE_NOT_FOUND");
    try {
      await sessions.interactionSession({ headers: req.headers, method: req.method ?? "" });
    } catch {
      return fail(401, "CORPORATE_SESSION_DENIED");
    }
    const declared = req.headers["content-length"];
    if (declared && (!/^\d+$/u.test(declared) || Number(declared) > maximumBody))
      return fail(413, "QA_PROXY_BODY_TOO_LARGE");
    const chunks: Buffer[] = [];
    let length = 0;
    const bodyTimer = setTimeout(() => {
      fail(408, "QA_PROXY_REQUEST_TIMEOUT");
      req.destroy();
    }, deadlineMs);
    try {
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk as Uint8Array);
        length += bytes.length;
        if (length > maximumBody) return fail(413, "QA_PROXY_BODY_TOO_LARGE");
        chunks.push(bytes);
      }
    } catch {
      return fail(400, "QA_PROXY_REQUEST_INVALID");
    } finally {
      clearTimeout(bodyTimer);
    }
    const headers: Record<string, string> = {};
    for (const key of requestHeaders) {
      const value = req.headers[key];
      if (typeof value === "string") headers[key] = value;
    }
    if (length) headers["content-length"] = String(length);
    await new Promise<void>((resolve) => {
      const upstream = httpRequest(
        {
          hostname: target.hostname,
          port: target.port || 80,
          path: `${parsed.pathname}${parsed.search}`,
          method: req.method,
          headers,
        },
        (response) => {
          const safe: Record<string, string> = {};
          for (const key of responseHeaders) {
            const value = response.headers[key];
            if (typeof value === "string") safe[key] = value;
          }
          if (safe.location?.startsWith("/")) safe.location = `/qa-api${safe.location}`;
          else delete safe.location;
          res.writeHead(response.statusCode ?? 502, safe);
          response.on("error", () => res.destroy());
          response.pipe(res);
          response.on("end", resolve);
        },
      );
      const timer = setTimeout(() => upstream.destroy(new Error("TIMEOUT")), deadlineMs);
      upstream.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
      upstream.on("error", () => {
        if (res.headersSent) res.destroy();
        else fail(503, "QA_API_UNAVAILABLE");
        resolve();
      });
      res.on("close", () => upstream.destroy());
      upstream.end(Buffer.concat(chunks));
    });
  };
}
