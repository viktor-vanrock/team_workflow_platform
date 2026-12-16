import { sha256 } from "@awp/platform-contracts";

import { qaValidationCapabilityRequirementSetV1 } from "./manifest-v1.4.ts";

const body = Object.freeze({
  id: qaValidationCapabilityRequirementSetV1.id,
  version: 2,
  requirements: Object.freeze(
    qaValidationCapabilityRequirementSetV1.requirements.map((requirement) =>
      requirement.requirementKey === "mattermost-pilot-messaging"
        ? Object.freeze({ ...requirement, capabilityKey: "messaging.notify" as const })
        : requirement,
    ),
  ),
});
export const qaValidationCapabilityRequirementSetV2 = Object.freeze({
  ...body,
  ref: Object.freeze({ id: body.id, version: body.version, contentHash: sha256(body) }),
});

const demoBody = Object.freeze({
  id: body.id,
  version: 3,
  requirements: Object.freeze(
    body.requirements
      .filter((requirement) => requirement.logicalRole !== "DEFECT_DESTINATION")
      .map((requirement) =>
        requirement.requirementKey === "jira-qa-request-authority"
          ? Object.freeze({ ...requirement, operations: Object.freeze(["request.create"]) })
          : requirement,
      ),
  ),
});
export const qaValidationCapabilityRequirementSetV3 = Object.freeze({
  ...demoBody,
  ref: Object.freeze({ id: demoBody.id, version: demoBody.version, contentHash: sha256(demoBody) }),
});

/** Never infer the version from client input; resolve an exact persisted context pin. */
export function resolveQaCapabilityRequirementSet(
  ref: Readonly<{ id: string; version: number; contentHash: string }>,
) {
  if (
    ref.version === qaValidationCapabilityRequirementSetV3.version &&
    (typeof process === "undefined" ||
      process.env.AWP_ENVIRONMENT !== "NON_PROD" ||
      process.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev")
  )
    return undefined;
  return [
    qaValidationCapabilityRequirementSetV1,
    qaValidationCapabilityRequirementSetV2,
    qaValidationCapabilityRequirementSetV3,
  ].find(
    (set) =>
      set.ref.id === ref.id &&
      set.ref.version === ref.version &&
      set.ref.contentHash === ref.contentHash,
  );
}
