import { DataSource } from "typeorm";
import { describe, expect, it } from "vitest";

import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { findDevMmCreateAssignees, resolveDevMmCreateAssignee } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-assignee.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("Mattermost create assignee lookup", () => {
  it.each(POSTGRES_TEST_IMAGES)("uses active AWP membership and verified Jira bindings on %s", async (image) => {
    const postgres = await startPostgres(image);
    const source = new DataSource({ type: "postgres", url: postgres.url });
    try {
      await source.initialize();
      await source.query(`
        CREATE TABLE identities (id uuid PRIMARY KEY, kind text NOT NULL);
        CREATE TABLE platform_user_profiles (principal_id uuid PRIMARY KEY, display_name text NOT NULL, username text NOT NULL);
        CREATE TABLE workspace_memberships (principal_id uuid, workspace_id text, state text, revoked_at timestamptz, valid_from timestamptz, valid_until timestamptz);
        CREATE TABLE external_principal_bindings (id uuid PRIMARY KEY, workspace_id text, principal_id uuid, connection_header_id text,
          provider_namespace text, external_principal_kind text, state text, revoked_at timestamptz, verified_at timestamptz,
          verification_evidence_hash text, external_principal_id text);
      `);
      const principal = "11111111-1111-4111-8111-111111111111";
      const other = "22222222-2222-4222-8222-222222222222";
      await source.query("INSERT INTO identities VALUES($1,'HUMAN'),($2,'HUMAN')", [principal, other]);
      await source.query("INSERT INTO platform_user_profiles VALUES($1,'Иван Иванов','ivan'),($2,'Иван Другой','other')", [principal, other]);
      await source.query("INSERT INTO workspace_memberships VALUES($1,'workspace','ACTIVE',NULL,now()-interval '1 day',NULL),($2,'other','ACTIVE',NULL,now()-interval '1 day',NULL)", [principal, other]);
      await source.query("INSERT INTO external_principal_bindings VALUES($1,'workspace',$2,'jira','instance','EXTERNAL_HUMAN','VERIFIED',NULL,now(),$3,'jira-ivan')", ["33333333-3333-4333-8333-333333333333", principal, `sha256:${"a".repeat(64)}`]);
      const input = { manager: source.manager, workspaceId: "workspace", connectionId: "jira", providerNamespace: "instance", authorize: async () => true };
      expect(await findDevMmCreateAssignees({ ...input, query: "Иван" })).toEqual({ state: "OK", candidates: [
        { principalId: principal, displayName: "Иван Иванов", username: "ivan", jiraBound: true },
      ] });
      expect(await resolveDevMmCreateAssignee({ ...input, principalId: principal })).toEqual({
        state: "OK", assignee: { principalId: principal, jiraLogin: "jira-ivan" },
      });
      await source.query("UPDATE external_principal_bindings SET revoked_at=now() WHERE principal_id=$1", [principal]);
      expect(await resolveDevMmCreateAssignee({ ...input, principalId: principal })).toEqual({ state: "UNBOUND" });
      expect(await resolveDevMmCreateAssignee({ ...input, principalId: other })).toEqual({ state: "NOT_FOUND" });
    } finally {
      await source.destroy();
      await postgres.stop();
    }
  });
});
