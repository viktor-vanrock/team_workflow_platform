import "../../../apps/api/node_modules/reflect-metadata/Reflect.js";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startCorporateQaHost } from "../../../apps/api/src/corporate-host.ts";
import * as corporateMain from "../../../apps/api/src/corporate-main.ts";
import * as agentConfig from "../../../apps/api/src/extensions/corporate-agent-config.ts";
import * as agentAuthority from "../../../apps/api/src/extensions/corporate-agent-grant-authority.ts";
import * as qaConfig from "../../../apps/api/src/extensions/corporate-qa-config.ts";
import * as composition from "../../../apps/api/src/extensions/corporate-startup-composition.ts";
import * as telemetryTransport from "../../../apps/api/src/extensions/corporate-telemetry-transport.ts";
import * as signing from "../../../apps/api/src/extensions/onboarding/corporate-signing-config.ts";
import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import * as telemetryRuntime from "../../../packages/platform-runtime-nest/src/index.ts";
import * as runtime from "../../../packages/runtime-composition/src/index.ts";

const identityRef = { id: "identity", version: 1, contentHash: `sha256:${"a".repeat(64)}` };
const telemetryDocument = { mode: "CORPORATE", collectorOrigin: "https://telemetry.example" };
const telemetryRef = { id: "telemetry", version: 1, contentHash: pilotContentHash(telemetryDocument) };
const deployment = {
  workspaceId: "workspace",
  projectIds: ["project"],
  identityPolicyRef: identityRef,
  telemetryPolicyRef: telemetryRef,
  endpoints: [
    { purpose: "browser", url: "https://web.example" },
    { purpose: "callback", url: "https://web.example/callback" },
    { purpose: "telemetry", allowedOrigin: "https://telemetry.example" },
  ],
};
const environment = { profile: "non-local", environmentScope: "NON_PROD", deployment, identityIssuer: "issuer", identityAudience: "audience" };
const workspace = { tokens: { issuer: "issuer", audience: "audience" }, session: { policyRef: identityRef, browserOrigin: "https://web.example", callbackUrl: "https://web.example/callback" } };
const qa = { schemaVersion: 1, deploymentPolicyHash: "hash", readinessPins: [], dodPins: [], defectPins: [], completionPins: [], stepUpPermissions: [] } as const;
const agent: readonly never[] = [];

function setup() {
  const actualLoadAgent = agentConfig.loadCorporateAgentConfig;
  const actualLoadQa = qaConfig.loadCorporateQaHostConfig;
  const initialize = vi.fn(async () => {});
  const source = { isInitialized: true, initialize, destroy: vi.fn(async () => {}) };
  const loadEnvironment = vi.spyOn(runtime, "loadEnvironment").mockReturnValue(environment as never);
  const loadWorkspace = vi.spyOn(runtime, "loadWorkspaceInstallationConfig").mockReturnValue(workspace as never);
  const createSource = vi.spyOn(runtime, "createWorkspaceInstallationDataSource").mockReturnValue(source as never);
  const prepareDatabase = vi.spyOn(runtime, "prepareDevQaDatabase");
  const loadDeployment = vi.spyOn(runtime, "loadDevQaDeployment");
  const publications = vi.fn(async () => ({ publications: [
    { kind: "NETWORK_POLICY", document: {}, ref: identityRef },
    { kind: "TELEMETRY_POLICY", document: telemetryDocument, ref: telemetryRef },
  ] }));
  vi.spyOn(runtime, "PublishedDeploymentReferences").mockImplementation(class {
    load = publications;
  } as never);
  vi.spyOn(runtime, "workspaceInstallationSessions").mockReturnValue({ sessions: {} } as never);
  vi.spyOn(runtime, "PinnedNetworkTransport").mockImplementation(class {
    agentOptionsForOrigin = vi.fn(() => ({}));
  } as never);
  vi.spyOn(runtime, "loadOptionalDevApiCorporateVaultConfig").mockReturnValue(undefined);
  vi.spyOn(signing, "hasCorporateSigningHostConfig").mockReturnValue(false);
  vi.spyOn(composition, "createCorporateStartupComposition").mockReturnValue({} as never);
  const createAgentAuthority = vi.spyOn(agentAuthority, "createCorporateAgentGrantAuthority").mockReturnValue({} as never);
  const loadAgent = vi.spyOn(agentConfig, "loadCorporateAgentConfig").mockReturnValue(agent);
  const loadQa = vi.spyOn(qaConfig, "loadCorporateQaHostConfig").mockReturnValue(qa);
  vi.spyOn(telemetryTransport, "disableDevTelemetryExport").mockReturnValue(false);
  vi.spyOn(telemetryTransport, "createCorporateTelemetryTransport").mockReturnValue({ authorizeExport: async () => true } as never);
  vi.spyOn(telemetryRuntime, "startTelemetry").mockResolvedValue({ health: () => ({}), flush: async () => {}, shutdown: async () => {} } as never);
  const bootstrap = vi.spyOn(corporateMain, "bootstrapCorporateQaApplication").mockResolvedValue({} as never);
  vi.stubEnv("AWP_CORPORATE_REPORT_LOCATORS_PATH", "/test/locators");
  vi.stubEnv("AWP_CORPORATE_REPORT_POLICY_PATH", "/test/policy");
  vi.stubEnv("AWP_CORPORATE_CA_PATH", undefined);
  return { initialize, source, loadEnvironment, loadWorkspace, createSource, prepareDatabase, loadDeployment, publications, loadAgent, loadQa, actualLoadAgent, actualLoadQa, createAgentAuthority, bootstrap };
}

describe("corporate QA host file startup", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each([
    { environment: undefined, flag: "true" },
    { environment: "dev", flag: undefined },
    { environment: undefined, flag: undefined },
  ])("uses the file path without both flags: $environment / $flag", async (flags) => {
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", flags.environment);
    vi.stubEnv("AWP_QA_WITHOUT_PROVIDERS_DEV", flags.flag);
    const f = setup();
    await startCorporateQaHost();
    expect(f.prepareDatabase).not.toHaveBeenCalled();
    expect(f.loadDeployment).not.toHaveBeenCalled();
    expect(f.loadAgent).toHaveBeenCalledOnce();
    expect(f.loadQa).toHaveBeenCalledOnce();
    expect(f.loadAgent).toHaveBeenCalledWith(environment);
    expect(f.loadQa.mock.calls[0]![0]).toBe(environment);
    expect(f.createAgentAuthority).toHaveBeenCalledWith(f.source, agent);
    expect(f.loadEnvironment.mock.invocationCallOrder[0]).toBeLessThan(f.loadWorkspace.mock.invocationCallOrder[0]!);
    expect(f.loadWorkspace.mock.invocationCallOrder[0]).toBeLessThan(f.createSource.mock.invocationCallOrder[0]!);
    expect(f.createSource.mock.invocationCallOrder[0]).toBeLessThan(f.initialize.mock.invocationCallOrder[0]!);
    expect(f.initialize.mock.invocationCallOrder[0]).toBeLessThan(f.publications.mock.invocationCallOrder[0]!);
    expect(f.publications.mock.invocationCallOrder[0]).toBeLessThan(f.loadAgent.mock.invocationCallOrder[0]!);
    expect(f.loadAgent.mock.invocationCallOrder[0]).toBeLessThan(f.loadQa.mock.invocationCallOrder[0]!);
    const context = f.bootstrap.mock.calls[0]![4];
    expect(context.environment).toBe(environment);
    expect(context.agentConfig).toBe(agent);
    expect(context.qaConfig).toBe(qa);
  });

  it.each([
    { loader: "agent", code: "CORPORATE_AGENT_CONFIG_INVALID" },
    { loader: "qa", code: "CORPORATE_QA_CONFIG_INVALID" },
  ] as const)("preserves the $loader file error", async ({ loader, code }) => {
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", undefined);
    vi.stubEnv("AWP_QA_WITHOUT_PROVIDERS_DEV", undefined);
    const f = setup();
    vi.stubEnv("AWP_CORPORATE_AGENT_CONFIG_PATH", "/");
    vi.stubEnv("AWP_CORPORATE_QA_CONFIG_PATH", "/");
    if (loader === "agent") f.loadAgent.mockImplementation(f.actualLoadAgent);
    else f.loadQa.mockImplementation(f.actualLoadQa);
    await expect(startCorporateQaHost()).rejects.toThrow(code);
    expect(f.prepareDatabase).not.toHaveBeenCalled();
    expect(f.loadDeployment).not.toHaveBeenCalled();
    expect(f.source.destroy).toHaveBeenCalledOnce();
    if (loader === "agent") expect(f.loadQa).not.toHaveBeenCalled();
    else expect(f.loadAgent).toHaveBeenCalledOnce();
  });
});
