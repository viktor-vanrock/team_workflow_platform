import { randomUUID } from "node:crypto";

import { DataSource } from "typeorm";
import { describe, expect, it, vi } from "vitest";

import { M0265DevMmBindingChallenges1700000000265 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0265-dev-mm-binding-challenges.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import {
  consumeDevMmBindingChallenge,
  issueDevMmBindingChallenge,
  revokeDevMmBinding,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-binding-challenges.ts";
import { resolveDevMmPollBinding } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-binding.ts";
import { devMmPollConnectionId } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-policy.ts";
import { devQaProjectId, devQaWorkspaceId } from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-binding.ts", () => ({
  resolveDevMmPollBinding: vi.fn().mockResolvedValue(null),
}));

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
  AWP_DEV_HERMES_MM_BINDING_ENABLED: "true",
  AWP_DEV_WORKER_CONFIG_SOURCE: "DB",
};
const externalUser = "ygosncfy1tgczp4fzbgtpp438y";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("dev MM challenge lifecycle", () => {
  it.each(POSTGRES_TEST_IMAGES)("consumes once and rolls back audit failure on %s", async (image) => {
    const postgres = await startPostgres(image);
    const source = new DataSource({ type: "postgres", url: postgres.url });
    try {
      await source.initialize();
      await source.query(`
        CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));
        CREATE TABLE connection_headers(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));
        CREATE TABLE identities(id uuid PRIMARY KEY,kind text NOT NULL);
        CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
        CREATE TABLE external_principal_bindings(id uuid PRIMARY KEY,workspace_id uuid,connection_header_id text,provider_namespace text,external_principal_kind text,external_principal_id text,principal_id uuid,state text,verification_method text,verification_evidence_hash text,verified_by uuid,verified_at timestamptz,revoked_by uuid,revoked_at timestamptz,revoke_reason text,resource_version bigint DEFAULT 1,created_at timestamptz,updated_at timestamptz);
        CREATE UNIQUE INDEX subject_active ON external_principal_bindings(workspace_id,connection_header_id,provider_namespace,external_principal_kind,external_principal_id) WHERE state IN ('PENDING','VERIFIED','CONFLICT');
        CREATE TABLE audit_events(id uuid,workspace_id uuid,project_id uuid,occurred_at timestamptz,actor jsonb,action text,outcome text,reason_code text,correlation_id uuid,causation_id uuid,authorization_basis jsonb,classification_key text,attributes jsonb);
        INSERT INTO platform_schema_versions VALUES('core',260,clock_timestamp());
      `);
      await source.query("INSERT INTO projects VALUES($1,$2)", [devQaWorkspaceId, devQaProjectId]);
      await source.query("INSERT INTO connection_headers VALUES($1,$2)", [devQaWorkspaceId, devMmPollConnectionId]);
      const principal = randomUUID();
      await source.query("INSERT INTO identities VALUES($1,'HUMAN')", [principal]);
      await new M0265DevMmBindingChallenges1700000000265().up(source.createQueryRunner());
      vi.mocked(resolveDevMmPollBinding).mockResolvedValue(null);
      const credentials = (await issueDevMmBindingChallenge(source, env, externalUser))!;
      expect(credentials).not.toBeNull();
      await source.query("CREATE FUNCTION reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$; CREATE TRIGGER reject_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_audit()");
      await expect(consumeDevMmBindingChallenge(source, env, principal, credentials.token, credentials.code)).rejects.toThrow();
      expect(await source.query("SELECT state FROM dev_mm_binding_challenges")).toEqual([{ state: "PENDING" }]);
      expect(await source.query("SELECT id FROM external_principal_bindings")).toEqual([]);
      await source.query("DROP TRIGGER reject_audit ON audit_events");
      const outcomes = await Promise.allSettled([
        consumeDevMmBindingChallenge(source, env, principal, credentials.token, credentials.code),
        consumeDevMmBindingChallenge(source, env, principal, credentials.token, credentials.code),
      ]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled" && outcome.value === "OK")).toHaveLength(1);
      expect(await source.query("SELECT state FROM dev_mm_binding_challenges")).toEqual([{ state: "CONSUMED" }]);
      expect(await source.query("SELECT id FROM external_principal_bindings WHERE state='VERIFIED'")).toHaveLength(1);
      expect(await consumeDevMmBindingChallenge(source, env, principal, credentials.token, credentials.code)).toBe("INVALID");
      vi.mocked(resolveDevMmPollBinding).mockResolvedValue(principal);
      expect(await revokeDevMmBinding(source, env, principal)).toBe("OK");
      expect(await source.query("SELECT state FROM external_principal_bindings")).toEqual([{ state: "REVOKED" }]);
      expect(await source.query("SELECT action FROM audit_events ORDER BY occurred_at")).toEqual([
        { action: "dev.mattermost.binding.create" }, { action: "dev.mattermost.binding.revoke" },
      ]);
    } finally {
      await source.destroy();
      await postgres.stop();
    }
  }, 120_000);
});
