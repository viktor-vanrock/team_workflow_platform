import { AsyncLocalStorage } from "node:async_hooks";

import type { JiraHttpDiagnostic } from "@awp/connector-jira";

import { devJiraOnlyWorker } from "./deployment-config.ts";

export const jiraDenyCodes = [
  "DENY_GUARD_DEPLOYMENT_STALE",
  "DENY_GUARD_ONBOARDING_VERSION",
  "DENY_GUARD_FENCE",
  "DENY_BINDING_CHAIN",
  "DENY_NETWORK_POLICY",
  "DENY_SECRET_UNAVAILABLE",
  "DENY_SECRET_POLICY",
  "DENY_TIMEOUT",
  "DENY_TLS",
  "DENY_OTHER",
] as const;
export type JiraDenyCode = (typeof jiraDenyCodes)[number];
type HttpDiagnostic = {
  step: "CREATE" | "SEARCH" | "READ";
  responseReceived: boolean;
  httpStatus: number;
  bodyBytes: number;
  elapsedMs: number;
  reauthAfterResponse: "allowed" | "denied" | "not_reached";
  parsed: "ok" | "fail";
  hasId: boolean;
  detail?: JiraDenyCode;
};
type Diagnostic = {
  detail?: JiraDenyCode;
  postSent: boolean;
  http?: HttpDiagnostic;
  leaseExpiresAt?: number;
};
const storage = new AsyncLocalStorage<Diagnostic>();
const httpStorage = new AsyncLocalStorage<HttpDiagnostic>();

export function jiraHttpFields(http: HttpDiagnostic): string {
  return `leaseRemainingMs=${jiraLeaseRemainingMs()} responseReceived=${http.responseReceived} httpStatus=${http.httpStatus} bodyBytes=${http.bodyBytes} elapsedMs=${http.elapsedMs} reauthAfterResponse=${http.reauthAfterResponse} parsed=${http.parsed} hasId=${http.hasId}${http.reauthAfterResponse === "denied" ? ` detail=${http.detail ?? "DENY_OTHER"}` : ""}`;
}

export function recordJiraLease(expiresAt: Date): void {
  const diagnostic = storage.getStore();
  const value = expiresAt.getTime();
  if (diagnostic && Number.isFinite(value)) diagnostic.leaseExpiresAt = value;
}

export function jiraLeaseRemainingMs(): number | "unknown" {
  const expiresAt = storage.getStore()?.leaseExpiresAt;
  return expiresAt === undefined
    ? "unknown"
    : Math.max(0, Math.round((expiresAt - Date.now()) / 1000) * 1000);
}

export const devJiraHttpDiagnostic: JiraHttpDiagnostic = {
  async run(step, work) {
    const parent = storage.getStore();
    if (!parent) return work();
    const http: HttpDiagnostic = {
      step,
      responseReceived: false,
      httpStatus: 0,
      bodyBytes: 0,
      elapsedMs: 0,
      reauthAfterResponse: "not_reached",
      parsed: "fail",
      hasId: false,
    };
    const started = performance.now();
    try {
      return await httpStorage.run(http, work);
    } finally {
      http.elapsedMs = Math.max(0, Math.round((performance.now() - started) / 100) * 100);
      parent.http = http;
      try {
        console.info(`DEV_JIRA_HTTP step=${step} ${jiraHttpFields(http)}`);
      } catch {
        void 0;
      }
    }
  },
  parsed(value) {
    const http = httpStorage.getStore();
    if (!http) return;
    http.parsed = "ok";
    http.hasId =
      !!value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof (value as Record<string, unknown>).id === "string" &&
      (value as Record<string, unknown>).id !== "";
  },
};

export function recordJiraHttpResponse(method: string, path: string, status: number): void {
  const http = httpStorage.getStore();
  if (
    !http ||
    !(
      (method === "POST" && /^\/rest\/api\/[23]\/issue$/u.test(path)) ||
      (method === "GET" &&
        /^\/rest\/api\/[23]\/(?:issue\/[^/]+|search(?:\/jql)?|project\/[^/]+)$/u.test(path))
    )
  )
    return;
  http.responseReceived = true;
  http.httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
}

export function recordJiraHttpBytes(method: string, path: string, bytes: number): void {
  const http = httpStorage.getStore();
  if (
    http?.responseReceived &&
    ((http.step === "CREATE" && method === "POST" && /^\/rest\/api\/[23]\/issue$/u.test(path)) ||
      (http.step !== "CREATE" &&
        method === "GET" &&
        /^\/rest\/api\/[23]\/(?:issue\/[^/]+|search(?:\/jql)?|project\/[^/]+)$/u.test(path)))
  )
    http.bodyBytes = bytes;
}

export function recordJiraHttpReauth(allowed: boolean): void {
  const http = httpStorage.getStore();
  if (!http?.responseReceived) return;
  http.reauthAfterResponse = allowed ? "allowed" : "denied";
  if (!allowed) http.detail = storage.getStore()?.detail ?? "DENY_OTHER";
}

export function withDevJiraDiagnostic<T>(work: () => T): T {
  if (!devJiraOnlyWorker({ component: "worker", env: process.env })) return work();
  return storage.run({ postSent: false }, work);
}

export function resetJiraDiagnostic(): void {
  const diagnostic = storage.getStore();
  if (diagnostic) {
    delete diagnostic.detail;
    delete diagnostic.http;
    diagnostic.postSent = false;
  }
}

export function recordJiraDeny(detail: JiraDenyCode): void {
  const diagnostic = storage.getStore();
  if (
    diagnostic &&
    jiraDenyCodes.includes(detail) &&
    (!diagnostic.detail || diagnostic.detail === "DENY_OTHER")
  )
    diagnostic.detail = detail;
}

export function recordJiraGuardDeny(error: unknown): void {
  const code = error instanceof Error ? error.message : "";
  if (code === "DEPLOYMENT_REVISION_STALE") recordJiraDeny("DENY_GUARD_DEPLOYMENT_STALE");
  else if (code === "PROJECT_EFFECT_ONBOARDING_VERSION_CONFLICT")
    recordJiraDeny("DENY_GUARD_ONBOARDING_VERSION");
  else if (
    [
      "PILOT_EFFECT_FENCED",
      "PILOT_ACCESS_REVOKED",
      "PILOT_PIN_CONFLICT",
      "PILOT_WINDOW_CLOSED",
      "COMMAND_EXECUTION_FENCE_REJECTED",
      "JIRA_EFFECT_FENCE_REJECTED",
    ].includes(code)
  )
    recordJiraDeny("DENY_GUARD_FENCE");
  else recordJiraDeny("DENY_OTHER");
}

export function recordJiraPostSent(method: string, pathname: string): void {
  const diagnostic = storage.getStore();
  if (diagnostic && method === "POST" && /^\/rest\/api\/[23]\/issue$/u.test(pathname))
    diagnostic.postSent = true;
}

export function jiraDiagnostic(): Readonly<Diagnostic> | undefined {
  return storage.getStore();
}
