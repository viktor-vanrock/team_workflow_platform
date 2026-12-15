import { isIP } from "node:net";

export function readDevBootstrapSsoCidrs(env: NodeJS.ProcessEnv): readonly string[] {
  return readCidrs(env.AWP_DEV_BOOTSTRAP_SSO_CIDRS, "SSO");
}

export function readDevBootstrapVaultCidrs(env: NodeJS.ProcessEnv): readonly string[] {
  return readCidrs(env.AWP_DEV_BOOTSTRAP_VAULT_CIDRS, "VAULT");
}

export function devBootstrapVaultEndpoint(env: NodeJS.ProcessEnv) {
  return {
    origin: "https://vault.dev.sberdevices.ru",
    addressRanges: [...readDevBootstrapVaultCidrs(env)].sort(),
    routes: [
      { path: "/v1/auth/advosd/login", match: "EXACT" as const, methods: ["POST"], queryKeys: [] },
      {
        path: "/v1/rndml/data/team-workflow-platform/workspace",
        match: "EXACT" as const,
        methods: ["GET"],
        queryKeys: ["version"],
      },
    ],
  };
}

export { devBootstrapJiraEndpoint } from "../../packages/runtime-composition/src/pilot/dev-jira-network.ts";

function readCidrs(raw: string | undefined, target: "SSO" | "VAULT"): readonly string[] {
  if (!raw?.trim()) throw new Error(`DEV_RUNTIME_BOOTSTRAP_${target}_CIDRS_REQUIRED`);
  const cidrs = raw.split(",").map((value) => value.trim());
  if (
    cidrs.length > 64 ||
    new Set(cidrs).size !== cidrs.length ||
    cidrs.some((cidr) => {
      const parts = cidr.split("/");
      const address = parts[0] ?? "";
      const prefix = parts[1] ?? "";
      const version = isIP(address);
      return (
        parts.length !== 2 ||
        !version ||
        !/^(0|[1-9][0-9]*)$/u.test(prefix) ||
        Number(prefix) > (version === 4 ? 32 : 128)
      );
    })
  )
    throw new Error(`DEV_RUNTIME_BOOTSTRAP_${target}_CIDRS_INVALID`);
  return cidrs;
}
