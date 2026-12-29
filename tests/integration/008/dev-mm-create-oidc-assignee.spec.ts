import { DataSource } from "typeorm";
import { describe, expect, it, vi } from "vitest";

import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { resolveDevMmCreateOidcAssignee } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-oidc-assignee.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("OIDC Jira assignee resolution", () => {
  it.each(POSTGRES_TEST_IMAGES)("checks identity and membership against %s", async (image) => {
    const postgres = await startPostgres(image);
    const source = new DataSource({ type: "postgres", url: postgres.url });
    try {
      await source.initialize();
      await source.query(`CREATE TABLE identities(id uuid PRIMARY KEY, kind text NOT NULL, issuer text NOT NULL, subject text NOT NULL);
        CREATE TABLE platform_user_profiles(principal_id uuid PRIMARY KEY, username text NOT NULL, last_authenticated_at timestamptz);
        CREATE TABLE workspace_memberships(principal_id uuid, workspace_id text, state text, revoked_at timestamptz,
          valid_from timestamptz, valid_until timestamptz);
        CREATE TABLE external_principal_bindings(workspace_id text, connection_header_id text, provider_namespace text,
          external_principal_kind text, external_principal_id text, principal_id uuid, state text)`);
      const principalId = "11111111-1111-4111-8111-111111111111";
      const otherId = "22222222-2222-4222-8222-222222222222";
      const issuer = "https://issuer.example/realm";
      await source.query("INSERT INTO identities VALUES($1,'HUMAN',$2,'subject-one')", [principalId, issuer]);
      await source.query("INSERT INTO platform_user_profiles VALUES($1,'avivashkin',now())", [principalId]);
      await source.query("INSERT INTO workspace_memberships VALUES($1,'workspace','ACTIVE',NULL,now()-interval '1 day',NULL)", [principalId]);
      const jiraUserIsActive = vi.fn().mockResolvedValue(true);
      const input = { manager: source.manager, workspaceId: "workspace", issuer, principalId,
        connectionId: "jira", providerNamespace: "jira.local",
        authorize: async () => true, jiraUserIsActive };
      await expect(resolveDevMmCreateOidcAssignee(input)).resolves.toEqual({ state: "OK",
        assignee: { principalId, jiraLogin: "avivashkin" } });
      await source.query("INSERT INTO identities VALUES($1,'HUMAN',$2,'subject-two')", [otherId, issuer]);
      await source.query("INSERT INTO platform_user_profiles VALUES($1,'AVIVASHKIN',now())", [otherId]);
      await expect(resolveDevMmCreateOidcAssignee(input)).resolves.toEqual({ state: "UNBOUND" });
      await source.query("DELETE FROM platform_user_profiles WHERE principal_id=$1", [otherId]);
      await source.query("INSERT INTO external_principal_bindings VALUES('workspace','jira','jira.local','EXTERNAL_HUMAN','different',$1,'REVOKED')", [principalId]);
      await expect(resolveDevMmCreateOidcAssignee(input)).resolves.toEqual({ state: "UNBOUND" });
      await source.query("DELETE FROM external_principal_bindings");
      await source.query("INSERT INTO external_principal_bindings VALUES('workspace','jira','jira.local','EXTERNAL_HUMAN','AVIVASHKIN',$1,'VERIFIED')", [otherId]);
      await expect(resolveDevMmCreateOidcAssignee(input)).resolves.toEqual({ state: "UNBOUND" });
      await source.query("DELETE FROM external_principal_bindings");
      await source.query("UPDATE workspace_memberships SET revoked_at=now() WHERE principal_id=$1", [principalId]);
      await expect(resolveDevMmCreateOidcAssignee(input)).resolves.toEqual({ state: "UNBOUND" });
    } finally {
      if (source.isInitialized) await source.destroy();
      await postgres.stop();
    }
  });
});
