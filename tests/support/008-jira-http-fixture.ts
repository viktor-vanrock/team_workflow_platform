import { Body, Controller, Get, HttpException, Module, Param, Put, Query } from "../../apps/api/node_modules/@nestjs/common/index.js";
import { NestFactory } from "../../apps/api/node_modules/@nestjs/core/index.js";
import { JiraModule } from "../../apps/mock-hub/src/jira/jira.module.ts";
import { type JiraScenario, JiraScenarioController } from "../../apps/mock-hub/src/jira/jira-scenarios.ts";
import { createMockHubDataSource } from "../../apps/mock-hub/src/persistence/data-source.ts";
import { migrateMockHub } from "../../apps/mock-hub/src/persistence/migration-runner.ts";

/** HTTP Jira backed by Mock Hub's own durable call audit, used only by integration fixtures. */
export async function startJiraHttpFixture008(databaseUrl: string) {
  const source = createMockHubDataSource(databaseUrl);
  let assignments = 0;
  let loseAssignmentResponse = false;
  let app: Awaited<ReturnType<typeof NestFactory.create>> | undefined;
  try {
    await migrateMockHub(source);
    @Controller()
    class TestJiraUserController {
      @Get("rest/api/2/user")
      user(@Query("username") username: string) {
        return { name: username, active: username === "mm-test-assignee" };
      }
      @Put("rest/api/2/issue/:key/assignee")
      async assign(@Param("key") key: string, @Body() body: { name: string }) {
        if (!/^RNDB2C-[1-9][0-9]*$/u.test(key) || body.name !== "mm-test-assignee")
          throw new HttpException("invalid request", 400);
        const rows = await source.query("UPDATE jira_mock_issues SET fields=jsonb_set(fields,'{assignee}',$2::jsonb) WHERE id=$1 RETURNING id",
          [key.slice("RNDB2C-".length), JSON.stringify({ name: body.name })]) as unknown[];
        if (!rows.length) throw new HttpException("not found", 404);
        assignments += 1;
        if (loseAssignmentResponse) throw new HttpException("response lost", 500);
        return {};
      }
    }
    @Module({ imports: [JiraModule.configured(source)], controllers: [TestJiraUserController] })
    class TestJiraModule {}
    app = await NestFactory.create(TestJiraModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    const origin = await app.getUrl();
    const scenarios = app.get(JiraScenarioController);
    return {
      origin,
      source,
      setScenario: async (scenario: JiraScenario) => await scenarios.set(scenario),
      setAssignmentAmbiguous: () => { loseAssignmentResponse = true; },
      assignmentCalls: () => assignments,
      resetAssignee: async (key: string) => {
        if (!/^RNDB2C-[1-9][0-9]*$/u.test(key)) throw new Error("TEST_JIRA_KEY_INVALID");
        await source.query("UPDATE jira_mock_issues SET fields=jsonb_set(fields,'{assignee}',$2::jsonb) WHERE id=$1",
          [key.slice("RNDB2C-".length), JSON.stringify({ name: "old-assignee" })]);
      },
      createCalls: async (): Promise<number> => {
        const rows = (await source.query(
          "SELECT count(*)::int AS count FROM jira_mock_effect_calls WHERE operation='CREATE'",
        )) as { count: number }[];
        return rows[0]!.count;
      },
      close: async () => {
        try {
          await app?.close();
        } finally {
          if (source.isInitialized) await source.destroy();
        }
      },
    };
  } catch (error) {
    await app?.close();
    if (source.isInitialized) await source.destroy();
    throw error;
  }
}
