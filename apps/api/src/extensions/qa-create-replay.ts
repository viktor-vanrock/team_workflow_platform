import type { QaOperationalRequestCreateInput } from "@awp/competency-qa/node";

export function qaCreateReplayPayload(
  stored: unknown,
  candidate: QaOperationalRequestCreateInput,
): QaOperationalRequestCreateInput {
  if (!stored || typeof stored !== "object" || Array.isArray(stored))
    throw new Error("QA_CREATE_PAYLOAD_VERSION_INVALID");
  const original = stored as Record<string, unknown>;
  const version = original.schemaVersion;
  if (version === 2) {
    if (typeof original.author !== "string" || !original.author.trim())
      throw new Error("QA_CREATE_PAYLOAD_VERSION_INVALID");
    return candidate;
  }
  if (version !== undefined) throw new Error("QA_CREATE_PAYLOAD_VERSION_INVALID");
  const legacy = { ...candidate };
  if (version === undefined) delete legacy.schemaVersion;
  delete legacy.scope;
  delete legacy.businessImpact;
  delete legacy.author;
  delete legacy.awpRequestUrl;
  return legacy;
}
