import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, expect, it } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import {
  finalizeWorkspaceIdentityPolicy,
  qaCanonicalIdentityPolicyId,
  workspaceIdentityPolicyDocument,
} from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import {
  createWorkspaceInstallationDataSource,
  loadWorkspaceInstallationConfig,
} from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";

const directory = mkdtempSync(join(tmpdir(), "awp-workspace-config-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const template = () =>
  JSON.parse(readFileSync("infra/deploy/workspace.config.example.json", "utf8"));
const load = (config: unknown) => {
  const path = join(directory, "config.json");
  writeFileSync(path, JSON.stringify(config));
  return loadWorkspaceInstallationConfig({ AWP_WORKSPACE_CONFIG_PATH: path });
};
it("canonicalizes the identity policy pin once without changing the identity settings", () => {
  const original = load(template());
  const document = workspaceIdentityPolicyDocument(original);
  const result = finalizeWorkspaceIdentityPolicy(original);
  expect(result.session.policyRef).toEqual({
    ...original.session.policyRef,
    id: qaCanonicalIdentityPolicyId,
    version: 1,
    contentHash: pilotContentHash(document),
  });
  expect(workspaceIdentityPolicyDocument(result)).toEqual(document);
  expect(result.tokens).toEqual(original.tokens);
  expect(result.network).toEqual(original.network);
  expect(result.encryptionKeyId).toBe(original.encryptionKeyId);
  expect(finalizeWorkspaceIdentityPolicy(result)).toEqual(result);
  expect(finalizeWorkspaceIdentityPolicy(original)).toEqual(result);
  const alreadyCanonical = {
    ...original,
    session: { ...original.session, policyRef: { ...original.session.policyRef, contentHash: pilotContentHash(document) as `sha256:${string}` } },
  };
  expect(finalizeWorkspaceIdentityPolicy(alreadyCanonical).session.policyRef).toEqual(
    alreadyCanonical.session.policyRef,
  );
  const changed = { ...result, tokens: { ...result.tokens, audience: "different-audience" } };
  expect(finalizeWorkspaceIdentityPolicy(changed).session.policyRef.version).toBe(
    result.session.policyRef.version + 1,
  );
  expect(() =>
    finalizeWorkspaceIdentityPolicy({
      ...original,
      session: { ...original.session, policyRef: { ...original.session.policyRef, version: 0 } },
    }),
  ).toThrow("WORKSPACE_IDENTITY_POLICY_REF_INVALID");
});
it("requires corporate mode, an exact callback origin and all project return paths", () => {
  expect(load(template()).tokens.mode).toBe("CORPORATE");
  for (const change of [
    (value: ReturnType<typeof template>) => {
      value.tokens.mode = "LOCAL_FIXTURE";
    },
    (value: ReturnType<typeof template>) => {
      value.network.mode = "LOCAL_FIXTURE";
    },
    (value: ReturnType<typeof template>) => {
      value.session.callbackUrl = "https://attacker.invalid/api/v1/auth/callback";
    },
    (value: ReturnType<typeof template>) => {
      value.session.returnPaths = ["/access"];
    },
  ]) {
    const value = template();
    change(value);
    expect(() => load(value)).toThrow("WORKSPACE_CORPORATE_CONFIGURATION_REQUIRED");
  }
});
it("uses TLS verification and the migration registry without automatic schema changes", () => {
  const path = join(directory, "database.url");
  writeFileSync(path, "postgresql://runtime:fixture@database.invalid:5432/qa\n");
  const source = createWorkspaceInstallationDataSource({ AWP_WORKSPACE_DATABASE_URL_FILE: path });
  expect(source.options).toMatchObject({
    ssl: { rejectUnauthorized: true },
    synchronize: false,
    migrationsRun: false,
    migrationsTransactionMode: "all",
  });
  expect(source.options.migrations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "M0235QaWorkspaceBootstrap1700000000235" }),
    ]),
  );
  expect(() =>
    createWorkspaceInstallationDataSource({
      AWP_WORKSPACE_DATABASE_URL_FILE: path,
      AWP_WORKSPACE_DATABASE_URL: "postgresql://other.invalid/qa",
    }),
  ).toThrow("WORKSPACE_DATABASE_CONFIGURATION_CONFLICT");
});
it("cannot override TLS through the DSN or unsupported TLS modes", () => {
  for (const value of [
    "https://database.invalid/qa",
    "postgresql://database.invalid/qa?sslmode=disable",
    "postgresql://database.invalid/qa#fragment",
  ])
    expect(() =>
      createWorkspaceInstallationDataSource({ AWP_WORKSPACE_DATABASE_URL: value }),
    ).toThrow("WORKSPACE_DATABASE_URL_INVALID");
  expect(() =>
    createWorkspaceInstallationDataSource({
      AWP_WORKSPACE_DATABASE_URL: "postgresql://database.invalid/qa",
      AWP_WORKSPACE_DATABASE_TLS: "prefer",
    }),
  ).toThrow("WORKSPACE_DATABASE_TLS_INVALID");
});
