import { AsyncLocalStorage } from "node:async_hooks";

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
type Diagnostic = { detail?: JiraDenyCode; postSent: boolean };
const storage = new AsyncLocalStorage<Diagnostic>();

export function withDevJiraDiagnostic<T>(work: () => T): T {
  if (!devJiraOnlyWorker({ component: "worker", env: process.env })) return work();
  return storage.run({ postSent: false }, work);
}

export function resetJiraDiagnostic(): void {
  const diagnostic = storage.getStore();
  if (diagnostic) {
    delete diagnostic.detail;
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
