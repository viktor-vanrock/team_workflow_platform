import { describe, expect, it } from "vitest";

import { mapDevGitLabReadOperations, validateDevGitLabReadProfile } from "../../../packages/runtime-composition/src/pilot/dev-gitlab-read-profile.ts";
import { generateDevGitLabConfiguration } from "../../../tools/deploy/dev-gitlab-configuration.mts";

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_GITLAB_ENABLED: "true",
};
const input = {
  env,
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
  capabilityKey: "source-context.read",
  contractVersion: "1.0.0",
  operations: ["merge-request.read", "commit.read", "build.read"],
  idempotencyStrategy: "NONE",
  confirmationMode: "AUTHORITATIVE_READ",
};

describe("dev GitLab read profile", () => {
  it("accepts only the declared read-only manifest surface", () => {
    expect(() => validateDevGitLabReadProfile(input)).not.toThrow();
    expect(mapDevGitLabReadOperations(input)).toEqual(input.operations.map((operation) => ({
      operation, effect: "READ", idempotencyStrategy: "NATURAL_KEY_LOOKUP", confirmationMode: "READ_BACK",
    })));
    const configuration = generateDevGitLabConfiguration(input);
    expect(configuration.connection.serviceIdentitySecretRef).toBe("secretref://dev/gitlab-read");
    expect(configuration.profile.capabilityConfigurations).toHaveLength(1);
    expect(configuration.profile.capabilityConfigurations[0]!.operations).toEqual(mapDevGitLabReadOperations(input));
  });

  it("rejects each missing flag and a different workspace or project", () => {
    for (const key of Object.keys(env))
      expect(() => validateDevGitLabReadProfile({ ...input, env: { ...env, [key]: undefined } })).toThrow();
    expect(() => validateDevGitLabReadProfile({ ...input, workspaceId: "other" })).toThrow();
    expect(() => validateDevGitLabReadProfile({ ...input, projectId: "other" })).toThrow();
  });

  it("rejects other capabilities, strategies, versions and operations", () => {
    for (const change of [
      { capabilityKey: "test-executor.trigger-status" },
      { contractVersion: "1.1.0" },
      { idempotencyStrategy: "RECONCILIATION" },
      { confirmationMode: "READ_BACK" },
      { operations: [...input.operations, "pipeline.trigger"] },
      { operations: ["merge-request.read", "commit.read"] },
      { operations: ["merge-request.read", "commit.read", "commit.read"] },
    ])
      expect(() => validateDevGitLabReadProfile({ ...input, ...change })).toThrow();
  });
});
