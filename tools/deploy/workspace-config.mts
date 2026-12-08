import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

import { finalizeWorkspaceIdentityPolicy } from "../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { PinnedNetworkTransport } from "../../packages/runtime-composition/src/pilot/network-policy.ts";

// Finalize reviewed, non-secret configuration; never generate or print credentials.
try {
  const path = process.argv[2];
  const output = process.argv[3];
  if (!path) throw new Error();
  const value = loadWorkspaceInstallationConfig({ AWP_WORKSPACE_CONFIG_PATH: path });
  if (/REPLACE_WITH|example\.org/u.test(JSON.stringify(value))) throw new Error();
  const identity = finalizeWorkspaceIdentityPolicy(value);
  const { ref, ...network } = value.network;
  const hash = (body: unknown) =>
    `sha256:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}` as const;
  const config = {
    ...identity,
    network: output ? value.network : { ...network, ref: { ...ref, contentHash: hash(network) } },
  };
  new PinnedNetworkTransport(config.network);
  // This file contains endpoints and policy metadata only. Preserve its existing permissions.
  if (output)
    writeFileSync(output, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  else writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  console.log("WORKSPACE_CONFIGURATION_FINALIZED");
} catch {
  console.error(
    "WORKSPACE_CONFIGURATION_INVALID: provide a reviewed config path; replace placeholders, HTTPS origins, MFA claims, CIDRs and policy expiry",
  );
  process.exitCode = 1;
}
