import type { QaOperationalRequestCreateInput } from "@awp/competency-qa/node";

export function qaCreateReplayPayload(
  stored: unknown,
  candidate: QaOperationalRequestCreateInput,
): QaOperationalRequestCreateInput {
  if (!stored || typeof stored !== "object" || Array.isArray(stored))
    throw new Error("QA_CREATE_PAYLOAD_VERSION_INVALID");
  const version = (stored as Record<string, unknown>).schemaVersion;
  if (version === 2) return candidate;
  if (version !== undefined) throw new Error("QA_CREATE_PAYLOAD_VERSION_INVALID");
  const legacy = { ...candidate };
  delete legacy.schemaVersion;
  return legacy;
}
