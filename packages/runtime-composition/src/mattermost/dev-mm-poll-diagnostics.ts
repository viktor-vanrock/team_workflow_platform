export type DevMmPollState = "PICKED" | "DELIVERED" | "SKIPPED" | "FAILED" | "STOPPED";
export type DevMmPollCode =
  | "OK"
  | "INPUT_UNAVAILABLE"
  | "ANCHOR_MISSING"
  | "RATE_LIMITED"
  | "HTTP_ERROR"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "AUTH_DENIED"
  | "LEASE_LOST"
  | "RESPONSE_INVALID"
  | "OTHER";
export type DevMmPollLoopState = "STARTED" | "DISABLED" | "STOPPED";
export type DevMmPollLoopCode =
  | "OK"
  | "FLAG_DISABLED"
  | "SCOPE_DENIED"
  | "POLICY_MISSING"
  | "MAPPING_MISSING"
  | "ANCHOR_MISSING"
  | "STARTUP_FAILED";

export function devMmAgentFailure(error: unknown): string {
  if (!(error instanceof Error)) return "OTHER";
  if (error.name === "TimeoutError" || error.name === "AbortError") return "TIMEOUT";
  const codes: Record<string, string> = {
    DEV_MM_AGENT_UNAVAILABLE: "CONFIG_UNAVAILABLE",
    DEV_MM_AGENT_CONTEXT_CHANGED: "CONTEXT_CHANGED",
    DEV_MM_AGENT_CONTEXT_UNAVAILABLE: "CONTEXT_UNAVAILABLE",
    DEV_MM_AGENT_ACCESS_DENIED: "ACCESS_DENIED",
    DEV_MM_AGENT_JIRA_CHANGED: "JIRA_CHANGED",
    DEV_MM_AGENT_EVIDENCE_INVALID: "EVIDENCE_INVALID",
    DEV_MM_AGENT_EVIDENCE_LIMIT: "EVIDENCE_LIMIT",
    DEV_MM_AGENT_INPUT_INVALID: "INPUT_INVALID",
    DEV_MM_AGENT_CONTEXT_LIMIT: "CONTEXT_LIMIT",
    DEV_MM_AGENT_STEP_LIMIT: "STEP_LIMIT",
    DEV_MM_AGENT_ABORTED: "TIMEOUT",
    DEV_MM_AGENT_MODEL_INVALID: "MODEL_INVALID",
    DEV_MM_AGENT_TOOL_INVALID: "TOOL_INVALID",
    DEV_MM_AGENT_TOOL_RESULT_INVALID: "TOOL_RESULT_INVALID",
    DEV_MM_AGENT_REMOTE_INPUT_INVALID: "REMOTE_INPUT_INVALID",
    DEV_MM_AGENT_REMOTE_RESPONSE_INVALID: "REMOTE_RESPONSE_INVALID",
    DEV_MM_JIRA_SEARCH_INPUT_INVALID: "JIRA_INPUT_INVALID",
    DEV_MM_JIRA_SEARCH_RESPONSE_INVALID: "JIRA_RESPONSE_INVALID",
    DEV_MM_JIRA_SEARCH_UNAVAILABLE: "JIRA_UNAVAILABLE",
    DEV_MM_JIRA_SEARCH_DENIED: "ACCESS_DENIED",
    DEV_MM_JIRA_ISSUE_TOO_LARGE: "JIRA_ISSUE_TOO_LARGE",
    DEV_MM_HERMES_POLICY_MISSING: "POLICY_MISSING",
    HERMES_RESPONSE_INVALID: "HERMES_RESPONSE_INVALID",
  };
  return codes[error.message] ?? "OTHER";
}

export function logDevMmPoll(state: DevMmPollState, code: DevMmPollCode, status: number): void {
  const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
  console.log(`DEV_MM_POLL state=${state} code=${code} httpStatus=${httpStatus}`);
}

export function logDevMmPollLoop(state: DevMmPollLoopState, code: DevMmPollLoopCode): void {
  console.log(`DEV_MM_POLL_LOOP state=${state} code=${code}`);
}

export function logDevMmHermes(
  stage: "CLASSIFIER" | "CHAT" | "THREAD_ROOT" | "THREAD_PLAN",
  code:
    | "DISABLED"
    | "GENERAL"
    | "UNKNOWN"
    | "OTHER_INTENT"
    | "CLARIFY"
    | "UNAVAILABLE"
    | "OK"
    | "TIMEOUT"
    | "POLICY_MISSING"
    | "RESPONSE_INVALID"
    | "FAILED",
): void {
  console.log(`DEV_MM_HERMES stage=${stage} code=${code}`);
}

export function devMmHermesFailure(
  error: unknown,
): "TIMEOUT" | "POLICY_MISSING" | "RESPONSE_INVALID" | "FAILED" {
  if (!(error instanceof Error)) return "FAILED";
  if (error.name === "TimeoutError" || error.name === "AbortError") return "TIMEOUT";
  if (error.message === "DEV_MM_HERMES_POLICY_MISSING") return "POLICY_MISSING";
  if (
    [
      "HERMES_RESPONSE_INVALID",
      "HERMES_CONTRACT_INVALID",
      "DEV_MM_CLASSIFIER_INVALID",
      "DEV_MM_CHAT_INVALID",
    ].includes(error.message)
  )
    return "RESPONSE_INVALID";
  return "FAILED";
}
