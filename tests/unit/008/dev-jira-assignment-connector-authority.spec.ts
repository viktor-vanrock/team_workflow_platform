import { afterEach, expect, it, vi } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import { DenyByDefaultAuthorizationPolicy } from "../../../packages/platform-core/src/index.ts";
import {
  TypeOrmIdentityRepository,
  TypeOrmScopedAccessRepository,
} from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { TypeOrmCorporateConnectorAuthority } from "../../../packages/runtime-composition/src/pilot/connector-authority.ts";

vi.mock("../../../packages/platform-core/src/index.ts", async (original) => ({
  ...(await original<typeof import("../../../packages/platform-core/src/index.ts")>()),
  validateConnectorCommandSnapshot: vi.fn(),
}));
afterEach(() => vi.restoreAllMocks());

it("requires separate assign permission and a command matching the exact write", async () => {
  const ref = {
    id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149107",
    version: 1,
    contentHash: `sha256:${"a".repeat(64)}`,
  };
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
    endpoint: "https://tasks.sberdevices.ru",
    expiresAt: "2099-01-01T00:00:00.000Z",
    routes: [],
  };
  const payload = {
    issueKey: "RNDB2C-12",
    summary: "Task",
    previousAssignee: "old",
    nextPrincipalId: "11111111-1111-4111-8111-111111111111",
    nextAssignee: "new",
  };
  const target = {
    workspaceId: binding.workspaceId,
    projectId: binding.projectId,
    projectKey: "RNDB2C",
    issueKey: payload.issueKey,
  };
  const command = {
    workspaceId: binding.workspaceId,
    projectId: binding.projectId,
    bindingRef: ref,
    profileRef: ref,
    commandType: "mattermost.task.assign",
    capability: {
      key: "operational-work-item",
      exactContractVersion: "1.0.0",
      operation: "request.assign",
      logicalRole: "QA_REQUEST_AUTHORITY",
    },
    actor: { kind: "HUMAN" },
    status: "DISPATCHED",
    effectGateDecision: "ALLOWED",
    recoveryPolicy: "NONE_AMBIGUOUS",
    source: { mattermostAssignDraftId: "draft" },
    executionLeaseExpiresAt: new Date(Date.now() + 60_000),
    payload,
    payloadHash: sha256(payload),
    target,
    targetHash: sha256(target),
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
  let assignAllowed = false;
  const decide = vi
    .spyOn(DenyByDefaultAuthorizationPolicy.prototype, "decide")
    .mockImplementation(
      (request) =>
        ({ allowed: request.permission !== "work-item.assign" || assignAllowed }) as never,
    );
  const authority = new TypeOrmCorporateConnectorAuthority(
    { query: vi.fn().mockResolvedValue([{}]) } as never,
    [
      {
        binding,
        integrationBindingRef: ref,
        serviceIdentity: { issuer: "issuer", subject: "subject", serviceKey: "service" },
        permissions: { CONNECTOR_WRITE: "work-item.create" },
      },
    ] as never,
    { load: vi.fn().mockResolvedValue(command), guard: { assertCommandAllowed: vi.fn() } } as never,
  );
  const url = new URL("https://tasks.sberdevices.ru/rest/api/2/issue/RNDB2C-12/assignee");
  const signal = new AbortController().signal;
  expect(
    await authority.authorizeJiraAssignmentRequest(binding as never, url, { name: "new" }, signal),
  ).toBe(false);
  expect(decide.mock.calls.map(([request]) => request.permission)).toEqual([
    "work-item.create",
    "work-item.assign",
  ]);
  assignAllowed = true;
  expect(
    await authority.authorizeJiraAssignmentRequest(binding as never, url, { name: "new" }, signal),
  ).toBe(true);
  expect(
    await authority.authorizeJiraAssignmentRequest(
      binding as never,
      url,
      { name: "someone-else" },
      signal,
    ),
  ).toBe(false);
});
