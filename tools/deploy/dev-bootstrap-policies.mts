import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import type {
  RuntimeConfigurationKind,
  RuntimeConfigurationPublication,
} from "../../packages/platform-persistence-typeorm/src/index.ts";
import { devQaProjectId, devQaWorkspaceId } from "../../packages/runtime-composition/src/pilot/dev-qa-config.ts";
import { readDevBootstrapSsoCidrs } from "./dev-bootstrap-network.mts";
import { readDevBootstrapWorkspace } from "./dev-bootstrap-workspace.mts";

export const devBootstrapWorkspaceId = devQaWorkspaceId;
export const devBootstrapProjectId = devQaProjectId;
export const devBootstrapMinimumValidityMs = 300_000;

type GeneratedPolicy = Readonly<{
  kind: RuntimeConfigurationKind;
  ref: RuntimeConfigurationPublication["ref"];
  document: RuntimeConfigurationPublication["document"];
  validUntil: string;
}>;

export function generateDevBootstrapPolicies(env: NodeJS.ProcessEnv): readonly GeneratedPolicy[] {
  if (
    env.AWP_ENVIRONMENT !== "NON_PROD" ||
    env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
    env.AWP_QA_WITHOUT_PROVIDERS_DEV !== "true"
  )
    throw new Error("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
  const cidrs = [...readDevBootstrapSsoCidrs(env)].sort();
  const workspace = readDevBootstrapWorkspace(env);
  const validUntil = workspace.network.validUntil;
  if (typeof validUntil !== "string" || !Number.isFinite(Date.parse(validUntil)))
    throw new Error("DEV_RUNTIME_BOOTSTRAP_NETWORK_EXPIRY_INVALID");
  if (Date.parse(validUntil) - Date.now() < devBootstrapMinimumValidityMs)
    throw new Error("DEV_RUNTIME_BOOTSTRAP_NETWORK_EXPIRY_TOO_SOON");
  const definitions: readonly Readonly<{
    kind: RuntimeConfigurationKind;
    id: string;
    document: RuntimeConfigurationPublication["document"];
  }>[] = [
    {
      kind: "INPUT_PACKAGE",
      id: "qa-input-package",
      document: {
        schemaVersion: 1,
        id: "qa-input-package",
        version: 1,
        profile: "integration",
        scope: { workspaceId: devBootstrapWorkspaceId, projectIds: [devBootstrapProjectId] },
        status: "NOT_REVIEWED_DEV",
      },
    },
    { kind: "SECRET_RESOLVER_POLICY", id: "qa-secret-resolver", document: { status: "NOT_CONFIGURED" } },
    { kind: "SIGNING_POLICY", id: "qa-signing", document: { status: "NOT_CONFIGURED" } },
    { kind: "TELEMETRY_POLICY", id: "qa-telemetry", document: { mode: "CORPORATE", export: "DISABLED_DEV" } },
    {
      kind: "NETWORK_POLICY",
      id: "qa-network",
      document: {
        mode: "CORPORATE",
        validUntil,
        deadlineMs: 5000,
        maximumRequestBytes: 65536,
        maximumResponseBytes: 65536,
        endpoints: [{
          origin: "https://sso.sberdevices.ru",
          addressRanges: cidrs,
          routes: [{ path: "/realms/sberdevices", match: "EXACT", methods: ["GET"], queryKeys: [] }],
        }],
      },
    },
    { kind: "ARTIFACT_POLICY", id: "qa-artifact", document: { status: "NOT_CONFIGURED" } },
    { kind: "MODEL_POLICY", id: "qa-model", document: { status: "NOT_CONFIGURED" } },
    { kind: "RECOVERY_POLICY", id: "qa-recovery", document: { status: "NOT_CONFIGURED" } },
  ];
  return definitions.map(({ kind, id, document }) => ({
    kind,
    ref: { id, version: 1, contentHash: pilotContentHash(document) as `sha256:${string}` },
    document,
    validUntil,
  }));
}
