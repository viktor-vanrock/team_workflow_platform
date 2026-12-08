import { isIP } from "node:net";

export function readDevBootstrapSsoCidrs(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = env.AWP_DEV_BOOTSTRAP_SSO_CIDRS;
  if (!raw?.trim()) throw new Error("DEV_RUNTIME_BOOTSTRAP_SSO_CIDRS_REQUIRED");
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
    throw new Error("DEV_RUNTIME_BOOTSTRAP_SSO_CIDRS_INVALID");
  return cidrs;
}
