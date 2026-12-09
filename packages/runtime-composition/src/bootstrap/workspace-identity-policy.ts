import { pilotContentHash } from "@awp/platform-core";

import type { WorkspaceInstallationConfig } from "./workspace-installation.ts";

export const qaCanonicalIdentityPolicyId = "qa-identity-canonical";

export function workspaceIdentityPolicyDocument(config: WorkspaceInstallationConfig) {
  const { policyRef: _policyRef, ...session } = config.session;
  void _policyRef;
  return { tokens: config.tokens, session };
}

export function finalizeWorkspaceIdentityPolicy(
  config: WorkspaceInstallationConfig,
): WorkspaceInstallationConfig {
  const ref = config.session.policyRef;
  if (!ref || !Number.isSafeInteger(ref.version) || ref.version < 1)
    throw new Error("WORKSPACE_IDENTITY_POLICY_REF_INVALID");
  const contentHash = pilotContentHash(workspaceIdentityPolicyDocument(config)) as `sha256:${string}`;
  const changed = ref.contentHash !== contentHash;
  const id = changed && ref.id !== qaCanonicalIdentityPolicyId ? qaCanonicalIdentityPolicyId : ref.id;
  const version = changed ? (ref.id === qaCanonicalIdentityPolicyId ? ref.version + 1 : 1) : ref.version;
  if (!Number.isSafeInteger(version)) throw new Error("WORKSPACE_IDENTITY_POLICY_REF_INVALID");
  return {
    ...config,
    session: { ...config.session, policyRef: { ...ref, id, version, contentHash } },
  };
}
