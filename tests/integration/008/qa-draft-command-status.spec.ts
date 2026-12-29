import "../../../apps/api/node_modules/reflect-metadata/Reflect.js";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { QaSessionGuard } from "../../../apps/api/src/extensions/qa-api-authorization.ts";
import { QaPackController } from "../../../apps/api/src/extensions/qa-pack.controller.ts";
import { createPlatformDataSource } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import {
  type RunningPostgres,
  startPostgres,
} from "../../../packages/platform-testkit/src/postgres.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "QA draft command status lookup",
  () => {
    let postgres: RunningPostgres;
    let source: ReturnType<typeof createPlatformDataSource>;
    let controller: QaPackController;
    const request = { headers: {}, method: "GET" };
    const workspace = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
    const project = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const draft = "00000000-0000-4000-8000-000000000001";
    beforeAll(async () => {
      postgres = await startPostgres(POSTGRES_TEST_IMAGES[0]!);
      source = createPlatformDataSource({ url: postgres.url, entities: [], migrations: [] });
      await source.initialize();
      await source.query(`CREATE TABLE intake_drafts(id uuid, workspace_id uuid, project_id uuid, state text, row_version integer, intake_payload jsonb, created_by text, work_type_definition_id uuid, hidden_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz);
      CREATE TABLE work_type_definitions(id uuid, work_type_key text);
      CREATE TABLE work_items(id uuid, workspace_id uuid, project_id uuid, source_draft_id uuid);
      CREATE TABLE connector_commands(id uuid, workspace_id uuid, project_id uuid, operation text, state text, payload jsonb, target jsonb)`);
      await source.query("INSERT INTO work_type_definitions VALUES ($1,'qa.validation')", [draft]);
      await source.query(
        "INSERT INTO intake_drafts(id,workspace_id,project_id,state,row_version,intake_payload,created_by,work_type_definition_id) VALUES ($1,$2,$3,'DRAFT',1,$4,'human',$1)",
        [draft, workspace, project, JSON.stringify({ requestedClassificationKey: "INTERNAL" })],
      );
      await new QaSessionGuard({
        authenticate: async () => async (input) => ({
          actor: {
            kind: "HUMAN" as const,
            principalId: "human",
            issuer: "issuer",
            subject: "subject",
          },
          scope: input.scope,
          classificationCeiling: "INTERNAL" as const,
          basis: {
            kind: "PROJECT" as const,
            policyVersion: "current",
            membershipRef: { id: "m", version: 1 },
            roleAssignmentRefs: [{ id: "r", version: 1 }],
            entitlementRefs: [{ id: "e", version: 1 }],
            skillContext: "NOT_APPLICABLE" as const,
          },
        }),
      }).canActivate({ switchToHttp: () => ({ getRequest: () => request }) } as never);
      controller = new QaPackController(source, {} as never, "DURABLE_WORKER", {} as never);
    }, 120_000);
    afterAll(async () => {
      await source?.destroy();
      await postgres?.stop();
    });
    const insert = async (id: string, sourceDraft: string | null, naturalKey: string) => {
      await source.query(
        "INSERT INTO connector_commands VALUES ($1,$2,$3,'request.create','DISPATCHED',$4,$5)",
        [
          id,
          workspace,
          project,
          JSON.stringify({ metadata: { source: { intakeDraftId: sourceDraft } } }),
          JSON.stringify({ naturalKey }),
        ],
      );
    };
    it("returns null when no command exists", async () => {
      expect(await controller.status(request, workspace, project, draft)).toMatchObject({
        command_id: null,
        command_state: null,
        command_ambiguous: false,
      });
    });
    it("prefers source draft over a different natural key and fallback", async () => {
      await insert("00000000-0000-4000-8000-000000000002", null, `qa-${draft}`);
      await insert("00000000-0000-4000-8000-000000000003", draft, "other");
      expect(await controller.status(request, workspace, project, draft)).toMatchObject({
        command_id: "00000000-0000-4000-8000-000000000003",
        command_ambiguous: false,
      });
    });
    it("reports multiple source commands without selecting one", async () => {
      await insert("00000000-0000-4000-8000-000000000004", draft, "another");
      expect(await controller.status(request, workspace, project, draft)).toMatchObject({
        command_id: null,
        command_state: null,
        command_ambiguous: true,
      });
    });
    it("uses the natural key fallback only when no source command exists", async () => {
      await source.query(
        "DELETE FROM connector_commands WHERE payload #>> '{metadata,source,intakeDraftId}'=$1",
        [draft],
      );
      expect(await controller.status(request, workspace, project, draft)).toMatchObject({
        command_id: "00000000-0000-4000-8000-000000000002",
        command_ambiguous: false,
      });
    });
    it("hides only the owner's draft without changing its state or Jira command", async () => {
      const response = { setHeader: () => {} };
      const foreignDraft = "00000000-0000-4000-8000-000000000010";
      await source.query(
        "INSERT INTO intake_drafts(id,workspace_id,project_id,state,row_version,intake_payload,created_by,work_type_definition_id) VALUES ($1,$2,$3,'DRAFT',1,$4,'other',$5)",
        [
          foreignDraft,
          workspace,
          project,
          JSON.stringify({ requestedClassificationKey: "INTERNAL" }),
          draft,
        ],
      );
      await expect(
        controller.hideOwnDraft(request, workspace, project, foreignDraft),
      ).rejects.toThrow("QA_DRAFT_NOT_FOUND");
      expect(
        (await controller.ownDrafts(request, workspace, project, response)).items,
      ).toHaveLength(1);
      const before = await source.query("SELECT state FROM connector_commands ORDER BY id");
      expect(await controller.hideOwnDraft(request, workspace, project, draft)).toEqual({
        hidden: true,
      });
      expect(
        (await controller.ownDrafts(request, workspace, project, response)).items,
      ).toHaveLength(0);
      expect(
        await source.query(
          "SELECT state, hidden_at IS NOT NULL AS hidden FROM intake_drafts WHERE id=$1",
          [draft],
        ),
      ).toEqual([{ state: "DRAFT", hidden: true }]);
      expect(await source.query("SELECT state FROM connector_commands ORDER BY id")).toEqual(
        before,
      );
      await expect(controller.hideOwnDraft(request, workspace, project, draft)).rejects.toThrow(
        "QA_DRAFT_NOT_FOUND",
      );
    });
  },
);
