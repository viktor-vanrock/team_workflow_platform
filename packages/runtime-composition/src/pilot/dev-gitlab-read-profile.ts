import { gitLabCapabilitySurface } from "@awp/connector-gitlab";

import { devGitLabEnabled } from "./dev-gitlab-network.ts";

const operations = ["merge-request.read", "commit.read", "build.read"] as const;

export function validateDevGitLabReadProfile(input: Readonly<{
  env: NodeJS.ProcessEnv;
  workspaceId: string;
  projectId: string;
  capabilityKey: string;
  contractVersion: string;
  operations: readonly string[];
  idempotencyStrategy: string;
  confirmationMode: string;
}>): void {
  const capability = gitLabCapabilitySurface.find((value) => value.capabilityKey === "source-context.read");
  if (
    !devGitLabEnabled(input.env, input) ||
    input.capabilityKey !== "source-context.read" ||
    input.contractVersion !== "1.0.0" ||
    input.idempotencyStrategy !== "NONE" ||
    input.confirmationMode !== "AUTHORITATIVE_READ" ||
    input.operations.length !== operations.length ||
    new Set(input.operations).size !== operations.length ||
    !operations.every((operation) => input.operations.includes(operation)) ||
    !capability ||
    capability.exactContractVersions.length !== 1 ||
    capability.exactContractVersions[0] !== input.contractVersion ||
    capability.supportedIdempotencyStrategies.length !== 1 ||
    capability.supportedIdempotencyStrategies[0] !== input.idempotencyStrategy ||
    capability.supportedConfirmationModes.length !== 1 ||
    capability.supportedConfirmationModes[0] !== input.confirmationMode ||
    capability.operations.length !== operations.length ||
    !operations.every((operation) => capability.operations.includes(operation))
  )
    throw new Error("DEV_GITLAB_READ_PROFILE_DENIED");
}

export function mapDevGitLabReadOperations(
  input: Parameters<typeof validateDevGitLabReadProfile>[0],
) {
  validateDevGitLabReadProfile(input);
  return operations.map((operation) => ({
    operation,
    effect: "READ" as const,
    idempotencyStrategy: "NATURAL_KEY_LOOKUP" as const,
    confirmationMode: "READ_BACK" as const,
  }));
}
