import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { JiraController } from "../../../apps/mock-hub/src/jira/jira.controller.ts";
import {
  JiraMockService,
  TypeOrmJiraRepository,
} from "../../../apps/mock-hub/src/jira/jira.repository.ts";
import {
  JiraScenarioController,
  TypeOrmJiraScenarioRepository,
} from "../../../apps/mock-hub/src/jira/jira-scenarios.ts";
import { createMockHubDataSource } from "../../../apps/mock-hub/src/persistence/data-source.ts";
import { migrateMockHub } from "../../../apps/mock-hub/src/persistence/migration-runner.ts";
import {
  JiraRequestCreateService,
  type RequestCreatePort,
} from "../../../packages/connector-jira/src/index.ts";
import {
  JiraEffectRepository,
  PersistentJiraRequestCreatePort,
} from "../../../packages/connector-jira-persistence-typeorm/src/index.ts";
import { createPlatformDataSource } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import {
  qaJiraLocalEntities,
  qaJiraLocalMigrations,
} from "../../../packages/runtime-composition/src/qa/composition.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true").each(POSTGRES_TEST_IMAGES)(
  "dev Jira create with expired effect lease on %s",
  (image) => {
    it("does not send a second POST from either owner after timeout and failed AMBIGUOUS write", async () => {
      const postgres = await startPostgres(image);
      const source = createPlatformDataSource({
        url: postgres.url,
        entities: qaJiraLocalEntities,
        migrations: qaJiraLocalMigrations,
      });
      const mock = createMockHubDataSource(postgres.url);
      try {
        await source.initialize();
        await source.runMigrations({ transaction: "all" });
        await migrateMockHub(mock);
        const controller = new JiraController(
          new JiraMockService(new TypeOrmJiraRepository(mock)),
          new JiraScenarioController(new TypeOrmJiraScenarioRepository(mock)),
        );
        const repository = new JiraEffectRepository(source);
        const draftId = randomUUID(),
          effectId = `effect:${randomUUID()}`;
        await repository.ensure({
          id: randomUUID(),
          commandId: randomUUID(),
          effectId,
          connectionRef: { id: "connection", version: 1 },
          profileRef: { id: "profile", version: 1 },
          operation: "request.create",
          targetHash: "sha256:target",
          payloadHash: "sha256:payload",
          marker: effectId,
          now: new Date(),
        });
        const claim = async () => {
          const now = new Date();
          return await repository.claim(
            effectId,
            randomUUID(),
            now,
            new Date(now.getTime() + 60_000),
          );
        };
        let searches = 0;
        const delegate: RequestCreatePort = {
          lookup: async () => {
            searches += 1;
            // Model Jira's delayed indexing: absence is never proof after POST.
            return { state: "PROVEN_ABSENT" };
          },
          create: async ({ fields }) => {
            try {
              await controller.create({
                fields: {
                  ...fields,
                  project: { id: "20803" },
                  issuetype: { id: "10000" },
                  labels: [`awp-${draftId}`],
                },
              });
              throw new Error("EXPECTED_TIMEOUT");
            } catch (error) {
              await source.query(
                "UPDATE jira_effect_reconciliations SET lease_until=clock_timestamp()-interval '1 second' WHERE effect_id=$1",
                [effectId],
              );
              throw error;
            }
          },
          observe: async () => {
            throw new Error("UNEXPECTED_OBSERVE");
          },
        };
        await controller.scenario({ scenario: "TIMEOUT_AFTER_EFFECT" });
        const firstClaim = await claim();
        const first = new JiraRequestCreateService(
          new PersistentJiraRequestCreatePort(delegate, repository, firstClaim, {
            ambiguousOnCreateFailure: true,
          }),
        );
        const input = {
          effectMarker: effectId,
          sourceDraftId: draftId,
          fields: { summary: "expiry" },
          subEffects: [],
        };
        await expect(first.execute(input)).rejects.toThrow("JIRA_EFFECT_FENCE_REJECTED");
        expect((await repository.byEffectId(effectId))?.state).toBe("EFFECT_IN_PROGRESS");
        await expect(first.execute(input)).rejects.toThrow("JIRA_EFFECT_FENCE_REJECTED");
        const second = new JiraRequestCreateService(
          new PersistentJiraRequestCreatePort(delegate, repository, await claim(), {
            ambiguousOnCreateFailure: true,
          }),
        );
        await expect(second.execute(input)).resolves.toMatchObject({ status: "AMBIGUOUS" });
        await expect(second.execute(input)).rejects.toThrow("JIRA_EFFECT_AMBIGUOUS");
        expect(searches).toBe(2);
        expect(
          await mock.query(
            "SELECT count(*)::int AS count FROM jira_mock_effect_calls WHERE operation='CREATE'",
          ),
        ).toEqual([{ count: 1 }]);
      } finally {
        if (mock.isInitialized) await mock.destroy();
        if (source.isInitialized) await source.destroy();
        await postgres.stop();
      }
    }, 120_000);
  },
);
