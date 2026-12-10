import { NetworkRequestError } from "../pilot/network-policy.ts";

export type HermesFailureCode =
  | "MODEL_UNAVAILABLE"
  | "MODEL_TIMEOUT"
  | "MODEL_HTTP_ERROR"
  | "MODEL_FORMAT_ERROR"
  | "MODEL_NETWORK_ERROR"
  | "MODEL_POLICY_DENIED"
  | "SERVICE_UNAVAILABLE";

export interface HermesFailure {
  reasonCode: HermesFailureCode;
  httpStatus?: number;
}

const codes: readonly string[] = [
  "MODEL_UNAVAILABLE",
  "MODEL_TIMEOUT",
  "MODEL_HTTP_ERROR",
  "MODEL_FORMAT_ERROR",
  "MODEL_NETWORK_ERROR",
  "MODEL_POLICY_DENIED",
  "SERVICE_UNAVAILABLE",
];

export function parseHermesFailure(
  reasonCode: unknown,
  httpStatus: unknown,
): HermesFailure | undefined {
  if (reasonCode === undefined && httpStatus === undefined) return undefined;
  if (
    typeof reasonCode !== "string" ||
    !codes.includes(reasonCode) ||
    (reasonCode === "MODEL_HTTP_ERROR"
      ? !Number.isInteger(httpStatus) || Number(httpStatus) < 400 || Number(httpStatus) > 599
      : httpStatus !== undefined)
  )
    throw new Error("HERMES_FAILURE_INVALID");
  return {
    reasonCode: reasonCode as HermesFailureCode,
    ...(reasonCode === "MODEL_HTTP_ERROR" ? { httpStatus: Number(httpStatus) } : {}),
  };
}

export class HermesModelFailure extends Error {
  readonly failure: HermesFailure;
  constructor(failure: HermesFailure) {
    super("HERMES_MODEL_FAILURE");
    this.failure = parseHermesFailure(failure.reasonCode, failure.httpStatus)!;
  }
}

export function modelFailure(error: unknown, timedOut = false): HermesFailure {
  if (timedOut) return { reasonCode: "MODEL_TIMEOUT" };
  if (error instanceof HermesModelFailure) return error.failure;
  if (error instanceof NetworkRequestError) {
    const reasons = {
      POLICY: "MODEL_POLICY_DENIED",
      NETWORK: "MODEL_NETWORK_ERROR",
      TIMEOUT: "MODEL_TIMEOUT",
      FORMAT: "MODEL_FORMAT_ERROR",
    } as const;
    return { reasonCode: reasons[error.category] };
  }
  return { reasonCode: "MODEL_NETWORK_ERROR" };
}

export function logHermesFailure(failure: HermesFailure): void {
  console.warn(JSON.stringify(parseHermesFailure(failure.reasonCode, failure.httpStatus)));
}
