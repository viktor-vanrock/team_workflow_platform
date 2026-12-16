import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createPlatformDataSource } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import {
  type RunningPostgres,
  startPostgres,
} from "../../../packages/platform-testkit/src/index.ts";
import { activateQaDemoCreateOnly } from "../../../packages/runtime-composition/src/bootstrap/qa-demo-create-only.ts";
import { prepareQaWorkspace } from "../../../packages/runtime-composition/src/bootstrap/qa-workspace.ts";
import {
  qaJiraLocalEntities,
  qaJiraLocalMigrations,
} from "../../../packages/runtime-composition/src/qa/composition.ts";

describe("dev create-only workspace bootstrap on PostgreSQL", () => {
  let postgres: RunningPostgres;
  let source: ReturnType<typeof createPlatformDataSource>;
  beforeAll(async () => {
    postgres = await startPostgres();
    source = createPlatformDataSource({
      url: postgres.url,
      entities: qaJiraLocalEntities,
      migrations: qaJiraLocalMigrations,
    });
    await source.initialize();
    await source.runMigrations({ transaction: "all" });
  }, 120_000);
  afterAll(async () => {
    if (source?.isInitialized) await source.destroy();
    await postgres?.stop();
  });

  it("registers and selects the new immutable definition, idempotently", async () => {
    const workspaceId = await prepareQaWorkspace(source);
    const [before] = await source.query(
      "SELECT active_definition_id,row_version FROM workspace_work_types WHERE workspace_id=$1 AND work_type_key='qa.validation'",
      [workspaceId],
    );
    const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
    await activateQaDemoCreateOnly(source, workspaceId, env);
    const [after] = (await source.query(
      "SELECT w.active_definition_id,w.row_version,d.definition_version,d.required_capabilities FROM workspace_work_types w JOIN work_type_definitions d ON d.id=w.active_definition_id WHERE w.workspace_id=$1 AND w.work_type_key='qa.validation'",
      [workspaceId],
    )) as {
      active_definition_id: string;
      row_version: number;
      definition_version: string;
      required_capabilities: { logicalRole: string; operations: string[] }[];
    }[];
    if (!after) throw new Error("QA_DEMO_DEFINITION_NOT_FOUND");
    expect(after.definition_version).toBe("1.6.0");
    expect(after.active_definition_id).not.toBe(before.active_definition_id);
    expect(
      after.required_capabilities.find(
        (item: { logicalRole: string }) => item.logicalRole === "QA_REQUEST_AUTHORITY",
      )?.operations,
    ).toEqual(["request.create"]);
    expect(
      after.required_capabilities.some((item) => item.logicalRole === "DEFECT_DESTINATION"),
    ).toBe(false);
    await activateQaDemoCreateOnly(source, workspaceId, env);
    const [replayed] = await source.query(
      "SELECT active_definition_id,row_version FROM workspace_work_types WHERE workspace_id=$1 AND work_type_key='qa.validation'",
      [workspaceId],
    );
    expect(replayed).toEqual({
      active_definition_id: after.active_definition_id,
      row_version: after.row_version,
    });
    const [old] = await source.query(
      "SELECT definition_version FROM work_type_definitions WHERE id=$1",
      [before.active_definition_id],
    );
    expect(old.definition_version).toBe("1.0.0");
  }, 30_000);
});
