import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { finalizeWorkspaceIdentityPolicy } from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { publishDevJiraAssigneeNetworkPolicy } from "../../../tools/deploy/dev-jira-assignee-network.mts";
import { publishDevJiraAssignmentNetworkPolicy } from "../../../tools/deploy/dev-jira-assignment-network.mts";
import { publishDevJiraNetworkPolicy } from "../../../tools/deploy/dev-jira-network-bootstrap.mts";
import { publishDevNetworkDeadlinePolicy } from "../../../tools/deploy/dev-network-deadline-bootstrap.mts";
import { startUs3DatabaseFixture, stopUs3DatabaseFixture } from "../../support/002-us3-database.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "Jira assignee network policy",
  () => {
    it.each(POSTGRES_TEST_IMAGES)(
      "publishes a separate policy idempotently on %s",
      async (image) => {
        const fixture = await startUs3DatabaseFixture({ postgresImage: image });
        const directory = mkdtempSync(join(tmpdir(), "awp-assignee-network-"));
        const path = join(directory, "workspace.json");
        const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
        const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
        try {
          await fixture.source.query(
            "INSERT INTO workspaces(id,key,name,state) VALUES($1,'bootstrap-qa','QA','ACTIVE')",
            [workspaceId],
          );
          await fixture.source.query(
            "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'bootstrap-qa','QA','ACTIVE','INTERNAL')",
            [projectId, workspaceId],
          );
          const original = loadWorkspaceInstallationConfig({
            AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json",
          });
          writeFileSync(
            path,
            JSON.stringify(
              finalizeWorkspaceIdentityPolicy({
                ...original,
                network: {
                  ...original.network,
                  validUntil: new Date(Date.now() + 3_600_000).toISOString(),
                },
              }),
            ),
          );
          const env = {
            AWP_ENVIRONMENT: "NON_PROD",
            AWP_SUPERADMIN_ENVIRONMENT: "dev",
            AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
            AWP_WORKSPACE_CONFIG_PATH: path,
            AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
            AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
            AWP_DEV_MATTERMOST_ENABLED: "true",
            AWP_DEV_MM_JIRA_CREATE_ENABLED: "true",
          };
          await publishDevJiraNetworkPolicy(fixture.source, env);
          await publishDevNetworkDeadlinePolicy(fixture.source, env, false, false);
          await publishDevNetworkDeadlinePolicy(fixture.source, env, true, false);
          const published = await publishDevJiraAssigneeNetworkPolicy(fixture.source, env, false);
          expect(published.version).toBe(1);
          expect(await publishDevJiraAssigneeNetworkPolicy(fixture.source, env, false)).toEqual(
            published,
          );
          const assignmentEnv = { ...env, AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true" };
          const assignment = await publishDevJiraAssignmentNetworkPolicy(
            fixture.source,
            assignmentEnv,
            false,
          );
          expect(assignment.id).not.toBe(published.id);
          expect(
            await publishDevJiraAssignmentNetworkPolicy(fixture.source, assignmentEnv, false),
          ).toEqual(assignment);
          expect(
            await fixture.source.query(
              "SELECT current_version,row_version FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2",
              [workspaceId, published.id],
            ),
          ).toEqual([{ current_version: 1, row_version: "1" }]);
          expect(
            await fixture.source.query(
              "SELECT current_version,row_version FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2",
              [workspaceId, assignment.id],
            ),
          ).toEqual([{ current_version: 1, row_version: "1" }]);
          await expect(
            publishDevNetworkDeadlinePolicy(fixture.source, env, true, false),
          ).resolves.toBeDefined();
        } finally {
          rmSync(directory, { recursive: true, force: true });
          await stopUs3DatabaseFixture(fixture);
        }
      },
      120_000,
    );
  },
);
