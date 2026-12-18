import { afterEach, expect, it, vi } from "vitest";

import { DenyByDefaultAuthorizationPolicy } from "../../../packages/platform-core/src/index.ts";
import {
  TypeOrmIdentityRepository,
  TypeOrmScopedAccessRepository,
} from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { logDevJiraCreateFailure } from "../../../packages/runtime-composition/src/jira/qa-corporate-worker-steps.ts";
import { TypeOrmCorporateConnectorAuthority } from "../../../packages/runtime-composition/src/pilot/connector-authority.ts";
import { withDevJiraDiagnostic } from "../../../packages/runtime-composition/src/pilot/dev-jira-diagnostic.ts";

vi.mock("../../../packages/platform-core/src/index.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../packages/platform-core/src/index.ts")>()),
  validateConnectorCommandSnapshot: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  ["DEPLOYMENT_REVISION_STALE", "DENY_GUARD_DEPLOYMENT_STALE"],
  ["PROJECT_EFFECT_ONBOARDING_VERSION_CONFLICT", "DENY_GUARD_ONBOARDING_VERSION"],
  ["PILOT_EFFECT_FENCED", "DENY_GUARD_FENCE"],
])("retains guard denial %s across the connector authority boundary", async (code, detail) => {
  vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
  vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
  const ref = { id: "ref", version: 1, contentHash: `sha256:${"a".repeat(64)}` };
  const binding = {
    workspaceId: "workspace",
    projectId: "project",
    servicePrincipalId: "service",
    ref,
    profileRef: ref,
    connectionRef: ref,
    policyRef: ref,
    provider: "JIRA",
    mode: "CORPORATE",
    endpoint: "https://example.test",
    expiresAt: "2099-01-01T00:00:00.000Z",
    routes: [],
  };
  vi.spyOn(TypeOrmIdentityRepository.prototype, "findByVerifiedSubject").mockResolvedValue({
    id: "service",
    kind: "SERVICE",
  } as never);
  vi.spyOn(TypeOrmScopedAccessRepository.prototype, "getWorkspace").mockResolvedValue({
    state: "ACTIVE",
  } as never);
  vi.spyOn(TypeOrmScopedAccessRepository.prototype, "getProject").mockResolvedValue({
    state: "ACTIVE",
    classification: {},
  } as never);
  vi.spyOn(TypeOrmScopedAccessRepository.prototype, "authorizationFacts").mockResolvedValue(
    {} as never,
  );
  vi.spyOn(DenyByDefaultAuthorizationPolicy.prototype, "decide").mockReturnValue({
    allowed: true,
  } as never);
  const guard = vi.fn().mockRejectedValue(new Error(code));
  const authority = new TypeOrmCorporateConnectorAuthority(
    { query: vi.fn().mockResolvedValue([{}]) } as never,
    [
      {
        binding,
        integrationBindingRef: ref,
        serviceIdentity: { issuer: "issuer", subject: "subject", serviceKey: "service" },
        permissions: { CONNECTOR_WRITE: "jira.write" },
      },
    ] as never,
    {
      load: vi.fn().mockResolvedValue({
        workspaceId: "workspace",
        projectId: "project",
        profileRef: ref,
        bindingRef: ref,
        status: "DISPATCHED",
        effectGateDecision: "ALLOWED",
        executionLeaseExpiresAt: new Date(Date.now() + 60_000),
      }),
      guard: { assertCommandAllowed: guard },
    } as never,
  );
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  await withDevJiraDiagnostic(async () => {
    expect(
      await authority.authorize(binding as never, "CONNECTOR_WRITE", new AbortController().signal),
    ).toBe(false);
    expect(guard).toHaveBeenCalledOnce();
    logDevJiraCreateFailure("POST", new Error("CORPORATE_CONNECTOR_DENIED"));
  });
  expect(log).toHaveBeenCalledWith(
    `DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=OTHER detail=${detail} errorClass=Error post_sent=false leaseRemainingMs=unknown responseReceived=false httpStatus=0 bodyBytes=0 elapsedMs=0 reauthAfterResponse=not_reached parsed=fail hasId=false`,
  );
});
