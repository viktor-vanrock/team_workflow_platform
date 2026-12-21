import { beforeEach, expect, it, vi } from "vitest";

import {
  consumeDevMmBindingChallenge,
  issueDevMmBindingChallenge,
  revokeDevMmBinding,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-binding-challenges.ts";
import {
  createDevMmBindingCredentials,
  devMmBindingVerifiers,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-binding-credentials.ts";
import { resolveDevMmPollBinding } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-binding.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-binding.ts", () => ({
  resolveDevMmPollBinding: vi.fn(),
}));

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
  AWP_DEV_HERMES_MM_BINDING_ENABLED: "true",
  AWP_DEV_WORKER_CONFIG_SOURCE: "DB",
};
const principal = "816449ad-e01d-44da-a2db-2df4622fd45a";
const externalUser = "ygosncfy1tgczp4fzbgtpp438y";
const challengeId = "7e02a161-b67d-4c38-b045-2118dbd46502";

beforeEach(() => vi.mocked(resolveDevMmPollBinding).mockReset().mockResolvedValue(null));

function store(handler: (sql: string, params: unknown[]) => unknown) {
  const query = vi.fn(async (sql: string, params: unknown[] = []) => handler(sql, params));
  const transaction = vi.fn(async (_isolation: string, callback: (manager: unknown) => unknown) =>
    callback({ query }),
  );
  return { source: { transaction } as never, query, transaction };
}

it("fails closed for every flag and invalid identities without opening a transaction", async () => {
  const db = store(() => []);
  for (const key of Object.keys(env))
    await expect(issueDevMmBindingChallenge(db.source, { ...env, [key]: undefined }, externalUser))
      .rejects.toThrow("DEV_MM_BINDING_DENIED");
  expect(await issueDevMmBindingChallenge(db.source, env, "bad")).toBeNull();
  expect(await consumeDevMmBindingChallenge(db.source, env, "bad", "bad", "bad")).toBe("INVALID");
  expect(db.transaction).not.toHaveBeenCalled();
});

it("issues only verifiers and refuses an existing pending challenge", async () => {
  let pending = false;
  const db = store((sql) => {
    if (sql.startsWith("SELECT id FROM dev_mm_binding_challenges")) return pending ? [{}] : [];
    return [];
  });
  const issued = await issueDevMmBindingChallenge(db.source, env, externalUser);
  expect(issued).not.toBeNull();
  const insert = db.query.mock.calls.find(([sql]) => sql.startsWith("INSERT INTO dev_mm_binding_challenges"))!;
  expect(insert[1]).not.toContain(issued!.token);
  expect(insert[1]).not.toContain(issued!.code);
  expect(insert[1]![6]).toEqual(devMmBindingVerifiers(issued!.token, issued!.code)!.tokenHash);
  pending = true;
  expect(await issueDevMmBindingChallenge(db.source, env, externalUser)).toBeNull();
});

it("consumes a valid challenge and writes binding and audit in the transaction", async () => {
  const credentials = createDevMmBindingCredentials();
  const verifiers = devMmBindingVerifiers(credentials.token, credentials.code)!;
  const db = store((sql) => {
    if (sql.startsWith("SELECT id FROM identities")) return [{ id: principal }];
    if (sql.startsWith("SELECT id,external_user_id"))
      return [{ id: challengeId, external_user_id: externalUser, token_hash: verifiers.tokenHash,
        code_verifier: verifiers.codeVerifier, state: "PENDING", failed_attempts: 0, expired: false }];
    return [];
  });
  expect(await consumeDevMmBindingChallenge(db.source, env, principal, credentials.token, credentials.code)).toBe("OK");
  expect(db.transaction).toHaveBeenCalledWith("SERIALIZABLE", expect.any(Function));
  expect(db.query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO external_principal_bindings"))).toBe(true);
  expect(db.query.mock.calls.some(([sql]) => sql.includes("state='CONSUMED'"))).toBe(true);
  expect(db.query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO audit_events"))).toBe(true);
});

it.each(["expired", "wrong", "used", "conflict"])("fails closed for %s", async (scenario) => {
  const credentials = createDevMmBindingCredentials();
  const verifiers = devMmBindingVerifiers(credentials.token, credentials.code)!;
  const db = store((sql) => {
    if (sql.startsWith("SELECT id FROM identities")) return [{ id: principal }];
    if (sql.startsWith("SELECT id,external_user_id"))
      return [{ id: challengeId, external_user_id: externalUser, token_hash: verifiers.tokenHash,
        code_verifier: verifiers.codeVerifier, state: scenario === "used" ? "CONSUMED" : "PENDING",
        failed_attempts: 4, expired: scenario === "expired" }];
    if (sql.startsWith("SELECT id FROM external_principal_bindings")) return scenario === "conflict" ? [{}] : [];
    return [];
  });
  const code = scenario === "wrong" ? (credentials.code === "00000000" ? "00000001" : "00000000") : credentials.code;
  expect(await consumeDevMmBindingChallenge(db.source, env, principal, credentials.token, code)).toBe(
    { expired: "EXPIRED", wrong: "LOCKED", used: "INVALID", conflict: "CONFLICT" }[scenario],
  );
  expect(db.query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO external_principal_bindings"))).toBe(false);
});

it("propagates audit failure instead of committing a successful binding", async () => {
  const credentials = createDevMmBindingCredentials();
  const verifiers = devMmBindingVerifiers(credentials.token, credentials.code)!;
  const db = store((sql) => {
    if (sql.startsWith("SELECT id FROM identities")) return [{}];
    if (sql.startsWith("SELECT id,external_user_id")) return [{ id: challengeId, external_user_id: externalUser,
      token_hash: verifiers.tokenHash, code_verifier: verifiers.codeVerifier, state: "PENDING", failed_attempts: 0, expired: false }];
    if (sql.startsWith("INSERT INTO audit_events")) throw new Error("AUDIT_FAILED");
    return [];
  });
  await expect(consumeDevMmBindingChallenge(db.source, env, principal, credentials.token, credentials.code))
    .rejects.toThrow("AUDIT_FAILED");
});

it("revokes only the matching principal's verified binding with audit", async () => {
  const db = store((sql) => {
    if (sql.startsWith("SELECT id FROM identities")) return [{}];
    if (sql.startsWith("SELECT id,external_principal_id")) return [{ id: challengeId, external_principal_id: externalUser }];
    return [];
  });
  vi.mocked(resolveDevMmPollBinding).mockResolvedValue(principal);
  expect(await revokeDevMmBinding(db.source, env, principal)).toBe("OK");
  expect(db.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE external_principal_bindings"))).toBe(true);
  expect(db.query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO audit_events"))).toBe(true);
});
