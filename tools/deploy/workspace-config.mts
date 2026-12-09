import { writeFileSync } from "node:fs";

import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { finalizeWorkspaceIdentityPolicy } from "../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { PinnedNetworkTransport } from "../../packages/runtime-composition/src/pilot/network-policy.ts";

export function configureWorkspace(args: readonly string[]): void {
  const paths: string[] = [];
  let validUntil: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--valid-until") {
      if (validUntil !== undefined || !args[index + 1]) throw new Error();
      validUntil = args[++index];
    } else if (arg.startsWith("--")) throw new Error();
    else paths.push(arg);
  }
  if (paths.length !== 2) throw new Error();
  const [path, output] = paths as [string, string];
  const value = loadWorkspaceInstallationConfig({ AWP_WORKSPACE_CONFIG_PATH: path });
  if (/REPLACE_WITH|example\.org/u.test(JSON.stringify(value))) throw new Error();
  if (validUntil !== undefined) {
    const parts = /^(\d{4})-(\d{2})-(\d{2})(?:T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,3})?Z)?$/u.exec(validUntil);
    const timestamp = Date.parse(validUntil);
    if (!parts || !Number.isFinite(timestamp)) throw new Error();
    const calendar = new Date(`${parts[1]}-${parts[2]}-${parts[3]}T00:00:00.000Z`);
    if (calendar.toISOString().slice(0, 10) !== `${parts[1]}-${parts[2]}-${parts[3]}`) throw new Error();
    validUntil = new Date(timestamp).toISOString();
  }
  const identity = finalizeWorkspaceIdentityPolicy(value);
  const { ref, ...originalNetwork } = value.network;
  if (!ref || !Number.isSafeInteger(ref.version) || ref.version < 1) throw new Error();
  const network = { ...originalNetwork, ...(validUntil ? { validUntil } : {}) };
  const contentHash = pilotContentHash(network) as `sha256:${string}`;
  const version = ref.contentHash === contentHash ? ref.version : ref.version + 1;
  if (!Number.isSafeInteger(version)) throw new Error();
  const config = { ...identity, network: { ...network, ref: { ...ref, version, contentHash } } };
  new PinnedNetworkTransport(config.network);
  writeFileSync(output, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
}

if (process.argv[1]?.endsWith("workspace-config.mts")) {
  try {
    configureWorkspace(process.argv.slice(2));
    console.log("WORKSPACE_CONFIGURATION_FINALIZED");
  } catch {
    console.error(
      "WORKSPACE_CONFIGURATION_INVALID: provide input and new output paths, reviewed configuration and optional --valid-until ISO UTC date",
    );
    process.exitCode = 1;
  }
}
