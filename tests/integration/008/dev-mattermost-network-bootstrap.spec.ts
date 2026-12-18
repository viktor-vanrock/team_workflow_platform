import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { finalizeWorkspaceIdentityPolicy } from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { publishDevJiraNetworkPolicy } from "../../../tools/deploy/dev-jira-network-bootstrap.mts";
import { publishDevMattermostMembershipEvidence } from "../../../tools/deploy/dev-mattermost-evidence-publication.mts";
import {
  publishDevMattermostNetworkChain,
  publishDevMattermostNetworkPolicy,
} from "../../../tools/deploy/dev-mattermost-network-bootstrap.mts";
import { publishDevMattermostConfiguration } from "../../../tools/deploy/dev-mattermost-publication.mts";
import { publishDevNetworkDeadlinePolicy } from "../../../tools/deploy/dev-network-deadline-bootstrap.mts";
import { startUs3DatabaseFixture, stopUs3DatabaseFixture } from "../../support/002-us3-database.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "dev Mattermost network publication",
  () => {
    it.each(POSTGRES_TEST_IMAGES)(
      "appends exactly one verified revision on %s",
      async (image) => {
        const fixture = await startUs3DatabaseFixture({ postgresImage: image });
        const directory = mkdtempSync(join(tmpdir(), "awp-mm-network-"));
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
                tokens: {
                  ...original.tokens,
                  issuer: "https://sso.sberdevices.ru/realms/sberdevices",
                },
                session: {
                  ...original.session,
                  browserOrigin: "https://workflow-platform.dev.sberdevices.ru",
                  callbackUrl: "https://workflow-platform.dev.sberdevices.ru/api/v1/auth/callback",
                },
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
            AWP_DEV_MATTERMOST_ENABLED: "true",
            AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
            AWP_WORKSPACE_CONFIG_PATH: path,
            AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
            AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
          };
          await expect(publishDevMattermostNetworkPolicy(fixture.source, env)).rejects.toThrow();
          const originalRef = await publishDevJiraNetworkPolicy(fixture.source, env);
          const snapshot = async () =>
            await fixture.source.query(
              "SELECT version,content_hash,publication_hash,semantic_body FROM runtime_configuration_revisions WHERE workspace_id=$1 AND configuration_id=$2 ORDER BY version",
              [workspaceId, originalRef.id],
            );
          const before = await snapshot();
          const ref = await publishDevMattermostNetworkChain(fixture.source, env);
          expect(ref).toMatchObject({ id: originalRef.id, version: 2 });
          const after = await snapshot();
          expect(after).toHaveLength(2);
          expect(after[0]).toEqual(before[0]);
          expect(after[0].semantic_body.document.deadlineMs).toBe(5000);
          expect(after[1].semantic_body.document.deadlineMs).toBe(10_000);
          expect(after[1].semantic_body.document.endpoints).toContainEqual({
            origin: "https://mm.sberdevices.ru",
            addressRanges: ["172.20.10.109/32"],
            routes: [{ path: "/api/v4/posts", match: "EXACT", methods: ["POST"], queryKeys: [] }],
          });
          expect(await publishDevMattermostNetworkPolicy(fixture.source, env)).toEqual(ref);
          expect(await publishDevMattermostNetworkChain(fixture.source, env)).toEqual(ref);
          await expect(
            publishDevMattermostNetworkPolicy(fixture.source, {
              ...env,
              AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.2/32",
            }),
          ).rejects.toThrow("DEV_MATTERMOST_NETWORK_POLICY_CONFLICT");
          for (const override of [
            { AWP_ENVIRONMENT: "PROD" },
            { AWP_SUPERADMIN_ENVIRONMENT: "prod" },
            { AWP_DEV_MATTERMOST_ENABLED: "false" },
          ])
            await expect(
              publishDevMattermostNetworkPolicy(fixture.source, { ...env, ...override }),
            ).rejects.toThrow("DEV_MATTERMOST_NETWORK_ENVIRONMENT_DENIED");
          await expect(
            publishDevMattermostNetworkChain(fixture.source, {
              ...env,
              AWP_DEV_MATTERMOST_ENABLED: "false",
            }),
          ).rejects.toThrow("DEV_MATTERMOST_NETWORK_ENVIRONMENT_DENIED");
          expect(await snapshot()).toEqual(after);
          const audits = await fixture.source.query(
            "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND action='runtime-config.bootstrap' ORDER BY occurred_at",
            [workspaceId],
          );
          expect(audits).toHaveLength(2);
          expect(audits[1]).toMatchObject({
            actor: { kind: "SERVICE" },
            attributes: { kind: "NETWORK_POLICY", ref },
          });
          const scope = { workspaceId, projectId, channelId: "knqa7tsun7fht8stxzh6zifa9o" };
          for (const override of [
            { AWP_ENVIRONMENT: undefined },
            { AWP_SUPERADMIN_ENVIRONMENT: undefined },
            { AWP_DEV_MATTERMOST_ENABLED: undefined },
          ])
            await expect(
              publishDevMattermostMembershipEvidence(
                fixture.source,
                { ...env, ...override },
                scope,
              ),
            ).rejects.toThrow("DEV_MATTERMOST_MEMBERSHIP_SCOPE_DENIED");
          await expect(
            publishDevMattermostMembershipEvidence(fixture.source, env, {
              ...scope,
              channelId: "other",
            }),
          ).rejects.toThrow("DEV_MATTERMOST_MEMBERSHIP_SCOPE_DENIED");
          const evidence = await publishDevMattermostMembershipEvidence(fixture.source, env, scope);
          expect(evidence.document).toMatchObject({
            attestedBy: "SERVICE",
            apiVerified: false,
            humanAcceptance: false,
          });
          expect(evidence.document.assertion).toContain("2026-12-16");
          expect(await publishDevMattermostMembershipEvidence(fixture.source, env, scope)).toEqual(
            evidence,
          );
          const evidenceRows = await fixture.source.query(
            "SELECT version FROM runtime_configuration_revisions WHERE workspace_id=$1 AND configuration_id=$2",
            [workspaceId, evidence.ref.id],
          );
          const evidenceAudits = await fixture.source.query(
            "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action='mattermost-demo-membership.bootstrap'",
            [workspaceId, projectId],
          );
          expect(evidenceRows).toHaveLength(1);
          expect(evidenceAudits).toHaveLength(1);
          expect(evidenceAudits[0]).toMatchObject({
            actor: { kind: "SERVICE" },
            attributes: { ref: evidence.ref },
          });
          for (const override of [
            { AWP_ENVIRONMENT: undefined },
            { AWP_SUPERADMIN_ENVIRONMENT: undefined },
            { AWP_DEV_MATTERMOST_ENABLED: undefined },
          ])
            await expect(
              publishDevMattermostConfiguration(
                fixture.source,
                { ...env, ...override },
                evidence.ref,
              ),
            ).rejects.toThrow("DEV_MATTERMOST_PUBLICATION_SCOPE_DENIED");
          await expect(
            publishDevMattermostConfiguration(fixture.source, env, {
              ...evidence.ref,
              contentHash: `sha256:${"f".repeat(64)}`,
            }),
          ).rejects.toThrow();
          const configuration = await publishDevMattermostConfiguration(
            fixture.source,
            env,
            evidence.ref,
          );
          const configurationSnapshot = async () =>
            (await fixture.source.query(
              "SELECT action,actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action='mattermost-configuration.bootstrap' ORDER BY attributes->>'id'",
              [workspaceId, projectId],
            )) as { actor: { kind: string } }[];
          const configurationAudits = await configurationSnapshot();
          expect(configuration.document).toMatchObject({
            provider: "mattermost",
            projects: [
              {
                projectId,
                endpoint: "https://mm.sberdevices.ru",
                integrationBindingRef: configuration.integrationBindingRef,
              },
            ],
          });
          const bindingAudits = (await fixture.source.query(
            "SELECT action,actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action IN ('mattermost-binding.bootstrap','mattermost-runtime-binding.bootstrap') ORDER BY action",
            [workspaceId, projectId],
          )) as { actor: { kind: string } }[];
          expect(bindingAudits).toHaveLength(2);
          expect(
            bindingAudits.every(
              (entry: { actor: { kind: string } }) => entry.actor.kind === "SERVICE",
            ),
          ).toBe(true);
          expect(configurationAudits).toHaveLength(2);
          expect(
            configurationAudits.every(
              (entry: { actor: { kind: string } }) => entry.actor.kind === "SERVICE",
            ),
          ).toBe(true);
          expect(
            await publishDevMattermostConfiguration(fixture.source, env, evidence.ref),
          ).toEqual(configuration);
          const upgraded = await publishDevNetworkDeadlinePolicy(fixture.source, env, true, false);
          expect(upgraded.version).toBe(3);
          const upgradedSnapshot = await snapshot();
          expect(upgradedSnapshot).toHaveLength(3);
          expect((upgradedSnapshot as unknown[]).slice(0, 2)).toEqual(after);
          expect(upgradedSnapshot[2].semantic_body.document).toEqual({
            ...after[1].semantic_body.document,
            deadlineMs: 25_000,
          });
          expect(await publishDevNetworkDeadlinePolicy(fixture.source, env, true, false)).toEqual(
            upgraded,
          );
          expect(
            await publishDevMattermostConfiguration(fixture.source, env, evidence.ref),
          ).toEqual(configuration);
          expect(await snapshot()).toEqual(upgradedSnapshot);
          expect(await configurationSnapshot()).toEqual(configurationAudits);
          expect(
            await fixture.source.query(
              "SELECT action,actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action IN ('mattermost-binding.bootstrap','mattermost-runtime-binding.bootstrap') ORDER BY action",
              [workspaceId, projectId],
            ),
          ).toEqual(bindingAudits);
          const published = await fixture.source.query(
            "SELECT r.content FROM connector_profile_revisions r WHERE r.workspace_id=$1 AND r.header_id=$2 AND r.version=1",
            [workspaceId, configuration.profile.id],
          );
          expect(published[0].content.profileConfiguration.value).toMatchObject({
            bot: { membershipEvidenceHash: evidence.ref.contentHash },
            connectionRef: { digest: configuration.connection.contentHash },
          });
          await fixture.source.query(
            "UPDATE connector_profile_headers SET key='drifted' WHERE workspace_id=$1 AND id=$2",
            [workspaceId, configuration.profile.id],
          );
          await expect(
            publishDevMattermostConfiguration(fixture.source, env, evidence.ref),
          ).rejects.toThrow("DEV_MATTERMOST_PUBLICATION_CONFLICT");
        } finally {
          rmSync(directory, { recursive: true, force: true });
          await stopUs3DatabaseFixture(fixture);
        }
      },
      120_000,
    );
  },
);
