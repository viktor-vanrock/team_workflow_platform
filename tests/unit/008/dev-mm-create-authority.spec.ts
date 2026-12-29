import { beforeEach, expect, it, vi } from "vitest";

import {
  currentDevMmPollCreateAuthority,
  currentDevMmPollCreateCommandAuthority,
  currentDevMmPollReadAuthority,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";

const mocks = vi.hoisted(() => ({
  binding: vi.fn(),
  project: vi.fn(),
  facts: vi.fn(),
  decide: vi.fn(),
}));

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-binding.ts", () => ({
  resolveDevMmPollBinding: mocks.binding,
}));
vi.mock("../../../packages/platform-core/src/identity-access/authorization-policy.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../packages/platform-core/src/identity-access/authorization-policy.ts")>()),
  DenyByDefaultAuthorizationPolicy: class { decide = mocks.decide; },
}));
vi.mock("../../../packages/platform-persistence-typeorm/src/identity-access.repository.ts", () => ({
  TypeOrmScopedAccessRepository: class {
    getProject = mocks.project;
    authorizationFacts = mocks.facts;
  },
}));

const principalId = "11111111-1111-4111-8111-111111111111";
const manager = { query: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  manager.query.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM identities")) return [{ issuer: "issuer", subject: "subject" }];
    if (sql.includes("FROM workspaces") || sql.includes("FROM projects")) return [{ id: "active" }];
    return [];
  });
  mocks.binding.mockResolvedValue(principalId);
  mocks.project.mockResolvedValue({ state: "ACTIVE", classification: { key: "INTERNAL" } });
  mocks.facts.mockResolvedValue({});
  mocks.decide.mockReturnValue({ allowed: true });
});

it("returns a real project authorization basis and human identity for command admission", async () => {
  const basis = { kind: "PROJECT", policyVersion: "1", membershipRef: { id: "member", version: 1 },
    entitlementRefs: [], roleAssignmentRefs: [], skillContext: "NOT_APPLICABLE" };
  mocks.decide.mockReturnValue({ allowed: true, basis });
  await expect(currentDevMmPollCreateCommandAuthority(manager as never, {}, "user")).resolves.toEqual({
    state: "AUTHORIZED", principalId, actor: { kind: "HUMAN", principalId, issuer: "issuer", subject: "subject" },
    basis, classification: "INTERNAL",
  });
  mocks.decide.mockReturnValue({ allowed: true });
  await expect(currentDevMmPollCreateCommandAuthority(manager as never, {}, "user")).resolves.toEqual({ state: "DENIED" });
});

it("checks the creation permission as an effect for the bound user", async () => {
  await expect(currentDevMmPollCreateAuthority(manager as never, {}, "user"))
    .resolves.toEqual({ state: "ALLOWED", principalId });
  expect(mocks.decide).toHaveBeenCalledWith(expect.objectContaining({
    permission: "work-item.create", operationClass: "EFFECT",
    context: expect.objectContaining({ actor: expect.objectContaining({ principalId }) }),
  }));
});

it("denies creation when the policy denies it", async () => {
  mocks.decide.mockReturnValue({ allowed: false });
  await expect(currentDevMmPollCreateAuthority(manager as never, {}, "user"))
    .resolves.toEqual({ state: "DENIED" });
});

it("does not grant creation access to an unbound Mattermost user", async () => {
  mocks.binding.mockResolvedValue(null);
  await expect(currentDevMmPollCreateAuthority(manager as never, {}, "user"))
    .resolves.toEqual({ state: "UNBOUND" });
  expect(mocks.decide).not.toHaveBeenCalled();
});

it("keeps read authorization separate from creation", async () => {
  await currentDevMmPollReadAuthority(manager as never, {}, "user");
  expect(mocks.decide).toHaveBeenCalledWith(expect.objectContaining({
    permission: "work-item.read", operationClass: "READ",
  }));
});
