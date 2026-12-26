import { DataSource } from "typeorm";
import { describe, expect, it, vi } from "vitest";

import { M0295DevMmCreateDrafts1700000000295 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0295-dev-mm-create-drafts.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { createDevMmCreateRuntimeSkills } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-runtime-skills.ts";
import { devQaProjectId, devQaWorkspaceId } from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

const authority = vi.hoisted(() => vi.fn());
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({
  currentDevMmPollCreateAuthority: authority,
}));

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("Mattermost creation status", () => {
  it.each(POSTGRES_TEST_IMAGES)("isolates the latest status per actor on %s", async (image) => {
    const postgres = await startPostgres(image);
    const source = new DataSource({ type: "postgres", url: postgres.url });
    try {
      await source.initialize();
      await source.query(`CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
        INSERT INTO platform_schema_versions VALUES('core',290,clock_timestamp());
        CREATE TABLE identities(id uuid PRIMARY KEY);
        CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));`);
      const principalId = "11111111-1111-4111-8111-111111111111";
      const otherPrincipal = "22222222-2222-4222-8222-222222222222";
      const authorId = "a".repeat(26);
      await source.query("INSERT INTO identities VALUES($1),($2)", [principalId, otherPrincipal]);
      await source.query("INSERT INTO projects VALUES($1,$2)", [devQaWorkspaceId, devQaProjectId]);
      await new M0295DevMmCreateDrafts1700000000295().up(source.createQueryRunner());
      const insert = async (id: string, principal: string, author: string, post: string, state: string,
        issue: string | null, created: string) => await source.query(`INSERT INTO dev_mm_create_drafts
        (id,workspace_id,project_id,principal_id,author_mm_user_id,channel_id,source_post_id,
         preview_channel_id,preview_post_id,preview_digest,confirmation_post_id,draft,draft_digest,state,
         jira_issue_key,created_at,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$6,$8,$9,$10,'{}'::jsonb,$9,$11,$12,$13,$13::timestamptz+interval '1 day')`,
      [id, devQaWorkspaceId, devQaProjectId, principal, author, "c".repeat(26), post, "d".repeat(26),
        "a".repeat(64), post, state, issue, created]);
      await insert("33333333-3333-4333-8333-333333333333", principalId, authorId, "f".repeat(26),
        "CREATED", "RNDB2C-1", "2026-01-01T00:00:00Z");
      await insert("44444444-4444-4444-8444-444444444444", otherPrincipal, "b".repeat(26), "g".repeat(26),
        "CREATED", "RNDB2C-2", "2026-01-03T00:00:00Z");
      await insert("55555555-5555-4555-8555-555555555555", principalId, authorId, "h".repeat(26),
        "AMBIGUOUS", null, "2026-01-02T00:00:00Z");
      authority.mockResolvedValue({ state: "ALLOWED", principalId });
      const skills = createDevMmCreateRuntimeSkills({ source, env: {}, authorId, principalId,
        connectionId: "66666666-6666-4666-8666-666666666666", providerNamespace: "jira.local",
        options: async () => ({ projectKey: "RNDB2C", priorities: [] }), renew: async () => undefined });
      await expect(skills[2]!.execute({})).resolves.toEqual({ state: "AMBIGUOUS" });
      authority.mockResolvedValue({ state: "DENIED" });
      await expect(skills[2]!.execute({})).rejects.toThrow("ACCESS_DENIED");
    } finally {
      await source.destroy();
      await postgres.stop();
    }
  });
});
