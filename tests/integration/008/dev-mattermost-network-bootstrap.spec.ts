import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { finalizeWorkspaceIdentityPolicy } from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { resolveDevMmPollBinding } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-binding.ts";
import {
  devMmPollConnectionId,
  devMmPollOperatorPrincipalId,
  devMmPollOperatorUserId,
  devMmPollProviderNamespace,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-policy.ts";
import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";
import { answerDevMmPollRequest } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts";
import { publishDevJiraNetworkPolicy } from "../../../tools/deploy/dev-jira-network-bootstrap.mts";
import { devMattermostConnectionId } from "../../../tools/deploy/dev-mattermost-configuration.mts";
import { publishDevMattermostMembershipEvidence } from "../../../tools/deploy/dev-mattermost-evidence-publication.mts";
import {
  publishDevMattermostNetworkChain,
  publishDevMattermostNetworkPolicy,
} from "../../../tools/deploy/dev-mattermost-network-bootstrap.mts";
import { publishDevMattermostConfiguration } from "../../../tools/deploy/dev-mattermost-publication.mts";
import { publishDevMmPoll } from "../../../tools/deploy/dev-mm-poll-publication.mts";
import { publishDevNetworkDeadlinePolicy } from "../../../tools/deploy/dev-network-deadline-bootstrap.mts";
import { startUs3DatabaseFixture, stopUs3DatabaseFixture } from "../../support/002-us3-database.ts";
import { exerciseDevMmPollJourney } from "../../support/008-dev-mm-poll-journey.ts";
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
          await fixture.source.query(
            "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'test','poll-operator','HUMAN','operator')",
            [devMmPollOperatorPrincipalId],
          );
          const pollEnv = { ...env, AWP_DEV_HERMES_MM_POLLING_ENABLED: "true" };
          await expect(publishDevMattermostNetworkPolicy(fixture.source, env)).rejects.toThrow();
          const originalRef = await publishDevJiraNetworkPolicy(fixture.source, env);
          await expect(publishDevMmPoll(fixture.source, pollEnv)).rejects.toThrow(
            "DEV_MM_POLL_CONNECTION_REQUIRED",
          );
          expect(
            await fixture.source.query(
              "SELECT 1 FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id='dev-mm-poll-network'",
              [workspaceId],
            ),
          ).toHaveLength(0);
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
          await expect(publishDevMmPoll(fixture.source, env)).rejects.toThrow(
            "DEV_MM_POLL_PUBLICATION_DENIED",
          );
          for (const key of [
            "AWP_ENVIRONMENT",
            "AWP_SUPERADMIN_ENVIRONMENT",
            "AWP_DEV_MATTERMOST_ENABLED",
            "AWP_DEV_HERMES_MM_POLLING_ENABLED",
          ])
            await expect(
              publishDevMmPoll(fixture.source, { ...pollEnv, [key]: undefined }),
            ).rejects.toThrow("DEV_MM_POLL_PUBLICATION_DENIED");
          const pollRef = await publishDevMmPoll(fixture.source, pollEnv);
          expect(await fixture.source.query(
            "SELECT configuration_id,current_version,state FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id='dev-mm-clarification-network'",
            [workspaceId],
          )).toEqual([expect.objectContaining({ configuration_id: "dev-mm-clarification-network", current_version: 1, state: "PUBLISHED" })]);
          expect(devMmPollConnectionId).toBe(devMattermostConnectionId);
          expect(pollRef).toMatchObject({ id: "dev-mm-poll-network", version: 1 });
          const hermesPolicies = async () => await fixture.source.query(
            "SELECT configuration_id,current_version,state FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id IN ('dev-mm-hermes-network','dev-mm-hermes-chat-network') ORDER BY configuration_id",
            [workspaceId],
          );
          expect(await hermesPolicies()).toEqual([]);
          const chatEnv = { ...pollEnv, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" };
          expect(await publishDevMmPoll(fixture.source, chatEnv)).toEqual(pollRef);
          expect(await hermesPolicies()).toEqual([
            expect.objectContaining({ configuration_id: "dev-mm-hermes-chat-network", current_version: 1, state: "PUBLISHED" }),
          ]);
          const bothEnv = { ...chatEnv, AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true" };
          expect(await publishDevMmPoll(fixture.source, bothEnv)).toEqual(pollRef);
          expect(await publishDevMmPoll(fixture.source, bothEnv)).toEqual(pollRef);
          expect(await hermesPolicies()).toEqual([
            expect.objectContaining({ configuration_id: "dev-mm-hermes-chat-network", current_version: 1, state: "PUBLISHED" }),
            expect.objectContaining({ configuration_id: "dev-mm-hermes-network", current_version: 1, state: "PUBLISHED" }),
          ]);
          const pollBinding = await fixture.source.query(
            "SELECT id,external_principal_id,principal_id,state,provider_namespace,verified_at,revoked_at FROM external_principal_bindings WHERE workspace_id=$1 AND provider_namespace=$2",
            [workspaceId, devMmPollProviderNamespace],
          );
          expect(pollBinding).toHaveLength(1);
          expect(pollBinding[0]).toMatchObject({
            external_principal_id: devMmPollOperatorUserId,
            principal_id: devMmPollOperatorPrincipalId,
            state: "VERIFIED",
            provider_namespace: devMmPollProviderNamespace,
            revoked_at: null,
          });
          expect(pollBinding[0].verified_at).toBeTruthy();
          const resolveBinding = (userId: string) =>
            fixture.source.transaction((manager) =>
              resolveDevMmPollBinding(manager, pollEnv, userId),
            );
          expect(await resolveBinding(devMmPollOperatorUserId)).toBe(devMmPollOperatorPrincipalId);
          expect(await resolveBinding("a".repeat(26))).toBeNull();
          const authority = (userId: string, classifications: readonly string[] = []) =>
            fixture.source.transaction((manager) =>
              currentDevMmPollReadAuthority(manager, pollEnv, userId, classifications),
            );
          expect(await authority("a".repeat(26))).toEqual({ state: "UNBOUND" });
          expect(await authority(devMmPollOperatorUserId)).toEqual({ state: "DENIED" });
          const membership = randomUUID();
          const role = randomUUID();
          const entitlement = randomUUID();
          await fixture.source.query(
            "INSERT INTO workspace_memberships(id,workspace_id,principal_id,state,valid_from) VALUES($1,$2,$3,'ACTIVE',clock_timestamp()-interval '1 minute')",
            [membership, workspaceId, devMmPollOperatorPrincipalId],
          );
          await fixture.source.query(
            "INSERT INTO role_assignments(id,workspace_id,project_id,principal_id,role_key,effect,permissions,valid_from) VALUES($1,$2,$3,$4,'requester','ALLOW','[\"work-item.read\"]',clock_timestamp()-interval '1 minute')",
            [role, workspaceId, projectId, devMmPollOperatorPrincipalId],
          );
          await fixture.source.query(
            "INSERT INTO project_entitlements(id,workspace_id,project_id,principal_id,effect,classification_ceiling_key,permissions,valid_from) VALUES($1,$2,$3,$4,'ALLOW','INTERNAL','[\"work-item.read\"]',clock_timestamp()-interval '1 minute')",
            [entitlement, workspaceId, projectId, devMmPollOperatorPrincipalId],
          );
          expect(await authority(devMmPollOperatorUserId, ["INTERNAL"])).toEqual({
            state: "ALLOWED",
            principalId: devMmPollOperatorPrincipalId,
          });
          const itemId = randomUUID();
          await fixture.source.query(
            `INSERT INTO work_items(id,workspace_id,project_id,work_type_definition_id,created_by,state,classification_key,created_at,title,normalized_status,requester_principal_id)
             SELECT $1,$2,$3,id,$4,'NEW','INTERNAL',clock_timestamp(),'private title','NEW',$4 FROM work_type_definitions LIMIT 1`,
            [itemId, workspaceId, projectId, devMmPollOperatorPrincipalId],
          );
          const answer = (user: string, message: string) =>
            fixture.source.transaction((manager) =>
              answerDevMmPollRequest(manager, pollEnv, user, message),
            );
          expect(await answer(devMmPollOperatorUserId, "@awp-bot мои запросы")).toEqual({
            state: "ANSWER",
            text: `${itemId} — private title: NEW`,
          });
          expect(await answer(devMmPollOperatorUserId, `@awp-bot статус ${itemId}`)).toEqual({
            state: "ANSWER",
            text: `${itemId} — private title: NEW`,
          });
          expect(await answer(devMmPollOperatorUserId, "@awp-bot сколько задач на Y?")).toEqual({
            state: "ANSWER",
            text: "Укажите номер задачи, чтобы узнать исполнителя, или Jira-логин в формате jira:login для поиска задач исполнителя.",
          });
          expect(await answer(devMmPollOperatorUserId, "@awp-bot создать задачу")).toEqual({
            state: "ANSWER",
            text: "Доступно: мои запросы, список задач проекта, статус, описание и исполнитель задачи по номеру.",
          });
          expect(await answer("a".repeat(26), "@awp-bot мои запросы")).toEqual({
            state: "UNBOUND",
          });
          await exerciseDevMmPollJourney(fixture.source, pollEnv);
          expect(await authority(devMmPollOperatorUserId, ["CONFIDENTIAL"])).toEqual({
            state: "DENIED",
          });
          await fixture.source.query(
            "UPDATE project_entitlements SET revoked_at=clock_timestamp() WHERE id=$1",
            [entitlement],
          );
          expect(await authority(devMmPollOperatorUserId)).toEqual({ state: "DENIED" });
          expect(await answer(devMmPollOperatorUserId, "@awp-bot мои запросы")).toEqual({
            state: "DENIED",
          });
          await fixture.source.query(
            "UPDATE external_principal_bindings SET provider_namespace='mattermost.other' WHERE id=$1",
            [pollBinding[0].id],
          );
          expect(await resolveBinding(devMmPollOperatorUserId)).toBeNull();
          await fixture.source.query(
            "UPDATE external_principal_bindings SET provider_namespace=$2 WHERE id=$1",
            [pollBinding[0].id, devMmPollProviderNamespace],
          );
          expect(await resolveBinding(devMmPollOperatorUserId)).toBe(devMmPollOperatorPrincipalId);
          expect(await publishDevMmPoll(fixture.source, pollEnv)).toEqual(pollRef);
          expect(
            await fixture.source.query(
              "SELECT 1 FROM audit_events WHERE workspace_id=$1 AND action='mattermost-poll-binding.bootstrap'",
              [workspaceId],
            ),
          ).toHaveLength(1);
          await fixture.source.query(
            "UPDATE external_principal_bindings SET state='REVOKED',revoked_at=clock_timestamp() WHERE id=$1",
            [pollBinding[0].id],
          );
          expect(await resolveBinding(devMmPollOperatorUserId)).toBeNull();
          await expect(publishDevMmPoll(fixture.source, pollEnv)).rejects.toThrow(
            "DEV_MM_POLL_BINDING_CONFLICT",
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
