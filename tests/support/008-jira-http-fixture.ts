import { Module } from "../../apps/api/node_modules/@nestjs/common/index.js";
import { NestFactory } from "../../apps/api/node_modules/@nestjs/core/index.js";

import { JiraModule } from "../../apps/mock-hub/src/jira/jira.module.ts";
import { JiraScenarioController, type JiraScenario } from "../../apps/mock-hub/src/jira/jira-scenarios.ts";
import { createMockHubDataSource } from "../../apps/mock-hub/src/persistence/data-source.ts";
import { migrateMockHub } from "../../apps/mock-hub/src/persistence/migration-runner.ts";

/** HTTP Jira backed by Mock Hub's own durable call audit, used only by integration fixtures. */
export async function startJiraHttpFixture008(databaseUrl: string) {
  const source = createMockHubDataSource(databaseUrl);
  let app: Awaited<ReturnType<typeof NestFactory.create>> | undefined;
  try {
    await migrateMockHub(source);
    @Module({ imports: [JiraModule.configured(source)] })
    class TestJiraModule {}
    app = await NestFactory.create(TestJiraModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    const origin = await app.getUrl();
    const scenarios = app.get(JiraScenarioController);
    return {
      origin,
      source,
      setScenario: async (scenario: JiraScenario) => await scenarios.set(scenario),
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
