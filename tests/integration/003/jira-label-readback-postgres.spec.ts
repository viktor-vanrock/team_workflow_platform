import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createPlatformDataSource } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import {
  type RunningPostgres,
  startPostgres,
} from "../../../packages/platform-testkit/src/index.ts";
import { loadEnvironment } from "../../../packages/runtime-composition/src/config/environment.ts";
import { createCorporateJiraCreateObservationAuthority } from "../../../packages/runtime-composition/src/jira/corporate-create-observation.ts";
import {
  qaJiraDevStatusMappings,
  qaJiraDevTarget,
} from "../../../packages/runtime-composition/src/jira/qa-jira-dev-mapping.ts";
import {
  qaJiraLocalEntities,
  qaJiraLocalMigrations,
} from "../../../packages/runtime-composition/src/qa/composition.ts";
import { QaIntakeDraftService } from "../../../packages/runtime-composition/src/qa/intake-draft-service.ts";
import {
  localPersonaIds,
  localSeedIds,
} from "../../../packages/runtime-composition/src/seed/local-seed.ts";
import { runQaJiraLocalSeed } from "../../../packages/runtime-composition/src/seed/qa-jira-local-seed.ts";

describe("Jira LABEL read-back against PostgreSQL", () => {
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
    await runQaJiraLocalSeed(
      source,
      loadEnvironment({
        AWP_ENVIRONMENT: "LOCAL",
        AWP_COMPOSITION: "qa-jira-local",
        AWP_EXTERNAL_NETWORK_MODE: "deny",
        AWP_MOCK_HUB_URL: "http://mock-hub:4010",
      }),
    );
  }, 120_000);
  afterAll(async () => {
    if (source?.isInitialized) await source.destroy();
    await postgres?.stop();
  });

  it("checks the stored draft author and all Jira scope markers", async () => {
    const workspaceId = localSeedIds.workspaceFunctional,
      projectId = localSeedIds.alpha,
      principalId = localPersonaIds["requester.alpha"];
    const { draft } = await new QaIntakeDraftService(source).create({
      workspaceId,
      projectId,
      principalId,
      requestKey: randomUUID(),
    });
    const ref = { id: randomUUID(), version: 1 };
    const command = {
      workspaceId,
      projectId,
      actor: { kind: "HUMAN", principalId },
      source: { intakeDraftId: draft.id },
    };
    const pins = {
      bindingRef: ref,
      profileRef: ref,
      mappingRef: ref,
      connectionRef: ref,
      profileContent: {
        ...qaJiraDevTarget,
        schemaVersion: 1,
        logicalRole: "QA_REQUEST_AUTHORITY",
        statusMappings: qaJiraDevStatusMappings,
        priorityMappings: [],
      },
      mappingContent: {},
      adapterFamily: "jira-dc-10-v2",
      adapterContractVersion: "1.0.0",
    };
    const fields = {
      project: { id: "20803" },
      labels: [`awp-p-${projectId}`, `awp-${draft.id}`],
      reporter: { name: "tuz_rndml_awp" },
      status: { id: "1", name: "Открыт" },
      updated: "2026-01-01T00:00:00Z",
    };
    const request = vi.fn(async () => ({
      json: async () => ({ id: "10", key: "RNDB2C-1", fields }),
    }));
    const authority = createCorporateJiraCreateObservationAuthority({
      source,
      grants: [
        {
          binding: {
            provider: "JIRA",
            workspaceId,
            projectId,
            ref,
            profileRef: ref,
            connectionRef: ref,
          },
          integrationBindingRef: ref,
        },
      ],
      factories: { jira: () => ({ request }) },
    } as never);
    const read = () =>
      authority.read(command as never, pins as never, { externalEntityId: "10" } as never);
    expect((await read()).requester.canonicalPrincipalId).toBe(principalId);
    fields.reporter.name = "wrong";
    await expect(read()).rejects.toThrow("CORPORATE_JIRA_CREATE_SCOPE_MISMATCH");
    fields.reporter.name = "tuz_rndml_awp";
    fields.labels.pop();
    await expect(read()).rejects.toThrow("CORPORATE_JIRA_CREATE_SCOPE_MISMATCH");
    fields.labels = [`awp-${draft.id}`];
    await expect(read()).rejects.toThrow("CORPORATE_JIRA_CREATE_SCOPE_MISMATCH");
    fields.labels = [`awp-p-${projectId}`, `awp-${draft.id}`];
    fields.project.id = "20804";
    await expect(read()).rejects.toThrow("CORPORATE_JIRA_CREATE_SCOPE_MISMATCH");
  }, 30_000);
});
