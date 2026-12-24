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
