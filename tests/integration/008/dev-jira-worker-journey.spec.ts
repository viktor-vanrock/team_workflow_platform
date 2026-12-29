import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startCorporateQaHost } from "../../../apps/api/src/corporate-host.ts";
import { currentAuthority } from "../../../apps/api/src/extensions/onboarding/durable-http.ts";
import { DurableValidationHttpApplication } from "../../../apps/api/src/extensions/onboarding/validation.application.ts";
import { QaSessionGuard } from "../../../apps/api/src/extensions/qa-api-authorization.ts";
import { QaPackController } from "../../../apps/api/src/extensions/qa-pack.controller.ts";
import { TypeOrmJiraRepository } from "../../../apps/mock-hub/src/jira/jira.repository.ts";
import { startCorporateWorkerHost } from "../../../apps/worker/src/corporate-host.ts";
import { JiraEffectRepository } from "../../../packages/connector-jira-persistence-typeorm/src/jira-effect.repository.ts";
import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import { activateQaDemoCreateOnly } from "../../../packages/runtime-composition/src/bootstrap/qa-demo-create-only.ts";
import { finalizeWorkspaceIdentityPolicy } from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { devMmPollOperatorPrincipalId } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-policy.ts";
import { PublishedPilotFence } from "../../../packages/runtime-composition/src/pilot/published-fence.ts";
import { localPersonaIds } from "../../../packages/runtime-composition/src/seed/local-seed.ts";
import { publishDevJiraProjectBinding } from "../../../tools/deploy/dev-jira-binding.mts";
import { publishDevJiraNetworkPolicy } from "../../../tools/deploy/dev-jira-network-bootstrap.mts";
import { publishDevJiraConfiguration } from "../../../tools/deploy/dev-jira-publication.mts";
import { publishDevMattermostMembershipEvidence } from "../../../tools/deploy/dev-mattermost-evidence-publication.mts";
import { publishDevMattermostNetworkChain } from "../../../tools/deploy/dev-mattermost-network-bootstrap.mts";
import { publishDevMattermostConfiguration } from "../../../tools/deploy/dev-mattermost-publication.mts";
import { publishDevMmPoll } from "../../../tools/deploy/dev-mm-poll-publication.mts";
import { publishGeneratedDevRuntime } from "../../../tools/deploy/dev-runtime-bootstrap.mts";
import { startBindingHttpFixture } from "../../support/007-binding-http-fixture.ts";
import { exerciseDevMmCreateJourney } from "../../support/008-dev-mm-create-journey.ts";
import { seedDevPilotFixture } from "../../support/008-dev-pilot-fixture.ts";
import { startJiraHttpFixture008 } from "../../support/008-jira-http-fixture.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

const endpoints = vi.hoisted(() => ({
  jiraPort: 0,
  vaultPort: 0,
  mattermostPort: 0,
  delayCreate: false,
}));

// Only the transport in this test is redirected. The corporate origin, routes,
// DNS/CIDR checks and all application authorization remain in use.
vi.mock("node:dns/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...original,
    lookup: async (hostname: string, options: { all: true; verbatim: true }) =>
      hostname === "sso.sberdevices.ru"
        ? [{ address: "192.0.2.1", family: 4 }]
        : hostname === "tasks.sberdevices.ru"
          ? [{ address: "10.135.255.197", family: 4 }]
          : hostname === "vault.dev.sberdevices.ru"
            ? [{ address: "172.18.0.143", family: 4 }]
            : hostname === "mm.sberdevices.ru"
              ? [{ address: "172.20.10.109", family: 4 }]
              : await original.lookup(hostname, options),
  };
});
vi.mock("node:https", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:https")>();
  const http = await import("node:http");
  return {
    ...original,
    request: (...args: unknown[]) => {
      const options = args[0] as import("node:https").RequestOptions;
      const port =
        options.servername === "tasks.sberdevices.ru"
          ? endpoints.jiraPort
          : options.servername === "vault.dev.sberdevices.ru"
            ? endpoints.vaultPort
            : options.servername === "mm.sberdevices.ru"
              ? endpoints.mattermostPort
              : 0;
      if (!port) return Reflect.apply(original.request, undefined, args);
      return http.request(
        {
          protocol: "http:",
          hostname: "127.0.0.1",
          port,
          method: options.method,
          path: options.path,
          headers: options.headers,
          signal: options.signal,
        },
        (response) => {
          const callback = args[1] as (response: import("node:http").IncomingMessage) => void;
          if (
            endpoints.delayCreate &&
            options.servername === "tasks.sberdevices.ru" &&
            options.method === "POST" &&
            options.path === "/rest/api/2/issue"
          )
            setTimeout(() => callback(response), 12_000);
          else callback(response);
        },
      );
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    readFile: (...args: unknown[]) =>
      args[0] === "/var/run/secrets/kubernetes.io/serviceaccount/token"
        ? Promise.resolve(Buffer.from("test.service.account"))
        : Reflect.apply(original.readFile, undefined, args),
  };
});
vi.mock(
  "../../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts")
    >()),
    devPilotPrincipalId: "30000000-0000-4000-8000-000000000003",
  }),
);

afterEach(() => vi.unstubAllEnvs());

const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const issuer = "https://sso.sberdevices.ru/realms/sberdevices";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "dev DB-backed Jira worker journey",
  () => {
    it.each(
      POSTGRES_TEST_IMAGES.flatMap((image) =>
        [
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: false,
            delayCreate: true,
            scenario: "confirms a Jira POST after a 12 second response delay without another POST",
          },
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: false,
            noValidate: true,
            scenario: "confirms and creates Jira using maintenance without validate",
          },
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: false,
            noValidate: true,
            mattermostEnabled: true,
            mattermostCreateBinding: true,
            scenario: "preserves QA creation with the additional Mattermost Jira binding",
          },
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: false,
            mattermostEnabled: true,
            mattermostCreateBinding: true,
            mattermostTask: true,
            scenario: "creates a Mattermost draft through durable admission and the Jira consumer",
          },
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: false,
            mattermostEnabled: true,
            mattermostCreateBinding: true,
            mattermostTask: true,
            oidcAssignee: true,
            scenario: "creates a Mattermost task using an OIDC Jira assignee",
          },
          ...([false, true] as const).map((assignmentAmbiguous) => ({
            image, lostResponse: false, crashAfterResponse: false, draftOnboarding: false,
            mattermostEnabled: true, mattermostCreateBinding: true, mattermostTask: true,
            oidcAssignee: true, assignment: true, assignmentAmbiguous,
            scenario: assignmentAmbiguous ? "quarantines an ambiguous Mattermost assignment" :
              "changes the Jira assignee after the originating author confirms",
          })),
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: false,
            mattermostEnabled: true,
            mattermostCreateBinding: true,
            mattermostTask: true,
            mattermostPoll: true,
            scenario: "creates a Mattermost task through HTTP polling and native Hermes tool calls",
          },
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: false,
            mattermostEnabled: true,
            mattermostCreateBinding: true,
            mattermostTask: true,
            mattermostOutcome: "AMBIGUOUS" as const,
            scenario: "does not repeat Mattermost Jira creation after a lost response and consumer restart",
          },
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: false,
            mattermostEnabled: true,
            mattermostCreateBinding: true,
            mattermostTask: true,
            mattermostOutcome: "REVOKED" as const,
            scenario: "does not send a confirmed Mattermost task after creation access is revoked",
          },
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: false,
            scenario: "validates, confirms idempotently and exposes the Jira link",
          },
          {
            image,
            lostResponse: true,
            crashAfterResponse: false,
            draftOnboarding: false,
            scenario: "quarantines a lost Jira response without another POST",
          },
          {
            image,
            lostResponse: false,
            crashAfterResponse: true,
            draftOnboarding: false,
            scenario:
              "leaves a returned Jira create unfinished after worker restart without another POST",
          },
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: true,
            scenario:
              "runs DRAFT hook, validation, evidence and one Jira create before repeating hook",
          },
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: false,
            mattermostEnabled: true,
            mattermostLostResponse: false,
            scenario:
              "sends exactly one Mattermost notification after Jira creation despite confirm replay and two workers",
          },
          {
            image,
            lostResponse: false,
            crashAfterResponse: false,
            draftOnboarding: false,
            mattermostEnabled: true,
            mattermostLostResponse: true,
            scenario: "does not retry Mattermost after a lost response and worker restart",
          },
          {
            image,
            lostResponse: true,
            crashAfterResponse: false,
            draftOnboarding: false,
            mattermostEnabled: true,
            mattermostLostResponse: false,
            scenario: "does not notify Mattermost when Jira creation is uncertain",
          },
        ].map((scenario) => ({
          mattermostEnabled: false,
          mattermostLostResponse: false,
          noValidate: false,
          delayCreate: false,
          mattermostCreateBinding: false,
          mattermostTask: false,
          oidcAssignee: false,
          mattermostPoll: false,
          assignment: false,
          assignmentAmbiguous: false,
          mattermostOutcome: "CREATED" as "CREATED" | "AMBIGUOUS" | "REVOKED",
          ...scenario,
        })),
      ),
    )(
      "$scenario on $image",
      async ({
        image,
        lostResponse,
        crashAfterResponse,
        draftOnboarding,
        mattermostEnabled,
        mattermostLostResponse,
        noValidate,
        delayCreate,
        mattermostCreateBinding,
        mattermostTask,
        oidcAssignee,
        mattermostPoll,
        mattermostOutcome,
        assignment,
        assignmentAmbiguous,
      }) => {
        const log =
          lostResponse || crashAfterResponse || mattermostLostResponse
            ? vi.spyOn(console, "error").mockImplementation(() => {})
            : undefined;
        const fixture = await startBindingHttpFixture(image, "SHADOW", { jira: true });
        let qa: Awaited<ReturnType<typeof startCorporateQaHost>> | undefined;
        let worker: Awaited<ReturnType<typeof startCorporateWorkerHost>> | undefined;
        let secondWorker: Awaited<ReturnType<typeof startCorporateWorkerHost>> | undefined;
        let jira: Awaited<ReturnType<typeof startJiraHttpFixture008>> | undefined;
        let restoreRecordCreated: (() => void) | undefined;
        let restoreJiraIssue: (() => void) | undefined;
        const mattermostPosts: {
          method: string | undefined;
          path: string | undefined;
          body: unknown;
        }[] = [];
        const mattermost = createServer((request, response) => {
          void (async () => {
            if (request.method === "GET") {
              response.writeHead(503, { "content-type": "application/json" });
              response.end("{}");
              return;
            }
            const observed = {
              method: request.method,
              path: request.url,
              body: undefined as unknown,
            };
            mattermostPosts.push(observed);
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
            observed.body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
            if (mattermostLostResponse) {
              response.destroy();
              return;
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ id: "test-mattermost-post" }));
          })().catch(() => response.destroy());
        });
        const vault = createServer((request, response) => {
          response.setHeader("content-type", "application/json");
          if (request.method === "POST" && request.url === "/v1/auth/advosd/login") {
            response.end(
              JSON.stringify({ auth: { client_token: "test-vault-token", lease_duration: 60 } }),
            );
          } else if (
            request.method === "GET" &&
            request.url === "/v1/rndml/data/team-workflow-platform/workspace"
          ) {
            response.end(
              JSON.stringify({
                data: {
                  data: {
                    JIRA_TOKEN: "test-jira-token",
                    MATTERMOST_BOT_TOKEN: "test-mattermost-token",
                  },
                  metadata: { version: 1, destroyed: false, deletion_time: "" },
                },
              }),
            );
          } else {
            response.statusCode = 404;
            response.end("{}");
          }
        });
        try {
          await new Promise<void>((resolve) => {
            vault.listen(0, "127.0.0.1", resolve);
          });
          endpoints.vaultPort = (vault.address() as AddressInfo).port;
          await new Promise<void>((resolve) => {
            mattermost.listen(0, "127.0.0.1", resolve);
          });
          endpoints.mattermostPort = (mattermost.address() as AddressInfo).port;
          const originalIssue = Object.getOwnPropertyDescriptor(
            TypeOrmJiraRepository.prototype,
            "issue",
          )!.value as TypeOrmJiraRepository["issue"];
          const issue = vi
            .spyOn(TypeOrmJiraRepository.prototype, "issue")
            .mockImplementation(async function (this: TypeOrmJiraRepository, id: string) {
              const result = await originalIssue.call(this, mattermostTask && /^RNDB2C-[1-9][0-9]*$/u.test(id)
                ? id.slice("RNDB2C-".length) : id);
              if (!result || result.projectId !== "20803") return result;
              if (result.key !== `QAC-${result.id}`) throw new Error("TEST_JIRA_KEY_INVALID");
              return { ...result, key: `RNDB2C-${result.id}` };
            });
          restoreJiraIssue = () => issue.mockRestore();
          jira = await startJiraHttpFixture008(fixture.postgres.url);
          endpoints.jiraPort = Number(new URL(jira.origin).port);
          const source = fixture.source;
          await source.query(
            "INSERT INTO workspaces(id,key,name,state) VALUES($1,'bootstrap-qa','QA','ACTIVE')",
            [workspaceId],
          );
          await source.query(
            "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'bootstrap-qa','QA','ACTIVE','INTERNAL')",
            [projectId, workspaceId],
          );
          // Reuse the already seeded integration administrator; do not issue new rights in runtime code.
          const admin = localPersonaIds["integration-admin.alpha"];
          await source.query(
            "INSERT INTO workspace_memberships(id,workspace_id,principal_id,state,valid_from) VALUES($1,$2,$3,'ACTIVE',clock_timestamp()-interval '1 minute')",
            [randomUUID(), workspaceId, admin],
          );
          await source.query(
            `INSERT INTO role_assignments(id,workspace_id,project_id,principal_id,role_key,effect,permissions,valid_from,project_access_scope,classification_ceiling_key)
        SELECT $1,$2,$3,principal_id,role_key,effect,permissions,clock_timestamp()-interval '1 minute','SELECTED_PROJECTS',classification_ceiling_key FROM role_assignments
        WHERE workspace_id=$4 AND principal_id=$5 AND (project_id=$6 OR (project_id IS NULL AND role_key='system-administrator')) AND role_key='system-administrator'`,
            [
              randomUUID(),
              workspaceId,
              projectId,
              fixture.scope.workspaceId,
              admin,
              fixture.scope.projectId,
            ],
          );
          await source.query(
            `INSERT INTO project_entitlements(id,workspace_id,project_id,principal_id,effect,classification_ceiling_key,permissions,valid_from)
        SELECT $1,$2,$3,principal_id,effect,classification_ceiling_key,permissions,clock_timestamp()-interval '1 minute' FROM project_entitlements
        WHERE workspace_id=$4 AND principal_id=$5 AND project_id=$6`,
            [
              randomUUID(),
              workspaceId,
              projectId,
              fixture.scope.workspaceId,
              admin,
              fixture.scope.projectId,
            ],
          );
          await source.query(
            "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'urn:awp:bootstrap','qa-workspace','SERVICE','QA bootstrap') ON CONFLICT (issuer,subject) DO NOTHING",
            [randomUUID()],
          );
          await source.query(
            `INSERT INTO workspace_work_types(id,workspace_id,work_type_key,active_definition_id,intake_state,changed_by,changed_at,reason)
        SELECT $1,$2,work_type_key,active_definition_id,intake_state,changed_by,clock_timestamp(),'test demo' FROM workspace_work_types WHERE workspace_id=$3 AND work_type_key='qa.validation'`,
            [randomUUID(), workspaceId, fixture.scope.workspaceId],
          );
          const original = loadWorkspaceInstallationConfig({
            AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json",
          });
          const networkDocument = {
            mode: original.network.mode,
            validUntil: new Date(Date.now() + 3_600_000).toISOString(),
            deadlineMs: original.network.deadlineMs,
            maximumRequestBytes: original.network.maximumRequestBytes,
            maximumResponseBytes: original.network.maximumResponseBytes,
            endpoints: [
              {
                origin: "https://sso.sberdevices.ru",
                addressRanges: ["192.0.2.1/32"],
                routes: [
                  {
                    path: "/realms/sberdevices/protocol/openid-connect/certs",
                    match: "EXACT" as const,
                    methods: ["GET"],
                    queryKeys: [],
                  },
                  {
                    path: "/realms/sberdevices/protocol/openid-connect/token",
                    match: "EXACT" as const,
                    methods: ["POST"],
                    queryKeys: [],
                  },
                ],
              },
            ],
          };
          const workspace = finalizeWorkspaceIdentityPolicy({
            ...original,
            tokens: {
              ...original.tokens,
              issuer,
              jwksUri: `${issuer}/protocol/openid-connect/certs`,
            },
            session: {
              ...original.session,
              browserOrigin: "https://workflow-platform.dev.sberdevices.ru",
              callbackUrl: "https://workflow-platform.dev.sberdevices.ru/api/v1/auth/callback",
              authorizationEndpoint: `${issuer}/protocol/openid-connect/auth`,
              tokenEndpoint: `${issuer}/protocol/openid-connect/token`,
            },
            network: {
              ...networkDocument,
              ref: {
                id: "qa-workspace-network",
                version: 1,
                contentHash: pilotContentHash(networkDocument) as `sha256:${string}`,
              },
            },
          });
          const path = join(fixture.directory, "demo-workspace.json");
          const keys = join(fixture.directory, "demo-session-keys.json");
          writeFileSync(path, JSON.stringify(workspace));
          writeFileSync(
            keys,
            JSON.stringify({ [workspace.encryptionKeyId]: Buffer.alloc(32, 1).toString("base64") }),
          );
          const env = {
            AWP_ENVIRONMENT: "NON_PROD",
            AWP_SUPERADMIN_ENVIRONMENT: "dev",
            AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
            AWP_WORKSPACE_CONFIG_PATH: path,
            AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
            AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
            AWP_RUNTIME_IMAGE_DIGEST: `sha256:${"a".repeat(64)}`,
            AWP_DEV_MM_JIRA_CREATE_ENABLED: mattermostCreateBinding ? "true" : undefined,
            AWP_DEV_MM_JIRA_ASSIGN_ENABLED: assignment ? "true" : undefined,
            AWP_DEV_HERMES_MM_POLLING_ENABLED: mattermostCreateBinding ? "true" : undefined,
            AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: mattermostCreateBinding ? "true" : undefined,
            AWP_DEV_HERMES_MM_AGENT_ENABLED: mattermostCreateBinding ? "true" : undefined,
            AWP_DEV_HERMES_MM_CHAT_ENABLED: assignment ? "true" : undefined,
            ...(mattermostEnabled
              ? { AWP_DEV_MATTERMOST_ENABLED: "true" }
              : { AWP_DEV_MATTERMOST_ENABLED: undefined }),
          };
          await activateQaDemoCreateOnly(source, workspaceId, env);
          await publishGeneratedDevRuntime(source, { ...env, AWP_DEV_MM_JIRA_ASSIGN_ENABLED: undefined });
          await publishDevJiraNetworkPolicy(source, env);
          const refs = await publishDevJiraConfiguration(source, env,
            mattermostCreateBinding ? { includeMattermostCreate: true } : undefined);
          const binding = await publishDevJiraProjectBinding(source, env, refs);
          const createBinding = mattermostCreateBinding ? await publishDevJiraProjectBinding(source, env,
            { connection: refs.connection, profile: refs.mmCreateProfile!, mapping: refs.mmCreateMapping! },
            { kind: "MATTERMOST_CREATE" }) : undefined;
          await seedDevPilotFixture(
            source,
            env,
            binding.integrationBindingRef,
            draftOnboarding ? "DRAFT" : "PILOT_ACTIVE",
          );
          let mm: Awaited<ReturnType<typeof publishDevMattermostConfiguration>> | undefined;
          if (mattermostEnabled) {
            await publishDevMattermostNetworkChain(source, env);
            const evidence = await publishDevMattermostMembershipEvidence(source, env, {
              workspaceId,
              projectId,
              channelId: "knqa7tsun7fht8stxzh6zifa9o",
            });
            mm = await publishDevMattermostConfiguration(source, env, evidence.ref);
            if (mattermostCreateBinding) {
              await source.query(
                "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'test','poll-operator','HUMAN','operator')",
                [devMmPollOperatorPrincipalId],
              );
              await publishDevMmPoll(source, env);
            }
          }
          const deployment = await publishGeneratedDevRuntime(source, env, binding, mm, undefined, createBinding);
          const environment: Record<string, string | undefined> = {
            ...env,
            NODE_ENV: "test",
            AWP_PILOT_ADAPTER_MODE: "controlled-sandbox",
            AWP_RUNTIME_PROFILE: "non-local",
            AWP_COMPOSITION: deployment.compositionKey,
            AWP_DATABASE_URL: fixture.postgres.url,
            AWP_WORKSPACE_DATABASE_URL: fixture.postgres.url,
            AWP_WORKSPACE_DATABASE_URL_FILE: undefined,
            AWP_WORKSPACE_DATABASE_TLS: "disable",
            AWP_EXTERNAL_NETWORK_MODE: "allowlisted",
            AWP_MOCK_HUB_URL: undefined,
            AWP_IDENTITY_ISSUER: workspace.tokens.issuer,
            AWP_IDENTITY_AUDIENCE: workspace.tokens.audience,
            AWP_SESSION_KEYS_PATH: keys,
            AWP_DEPLOYMENT_CONFIG: undefined,
            AWP_CORPORATE_QA_CONFIG_PATH: undefined,
            AWP_CORPORATE_AGENT_CONFIG_PATH: undefined,
            AWP_CORPORATE_VAULT_CONFIG_PATH: join(fixture.directory, "absent-vault"),
            AWP_CORPORATE_SIGNING_CONFIG_PATH: join(fixture.directory, "absent-signing"),
            AWP_CORPORATE_REPORT_POLICY_PATH: join(fixture.directory, "absent-policy"),
            AWP_CORPORATE_REPORT_LOCATORS_PATH: join(fixture.directory, "absent-locators"),
            AWP_TELEMETRY_CLIENT_CERT_PATH: undefined,
            AWP_TELEMETRY_CLIENT_KEY_PATH: undefined,
            AWP_DEV_WORKER_CONFIG_SOURCE: "DB",
            WORKER_HEALTH_PORT: "0",
            PORT: "0",
          };
          for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
          qa = await startCorporateQaHost();
          if (mattermostTask) {
            if (mattermostOutcome === "AMBIGUOUS") await jira.setScenario("TIMEOUT_AFTER_EFFECT");
            await exerciseDevMmCreateJourney({ source, deployment, env: process.env,
              createCalls: jira.createCalls, outcome: mattermostOutcome, poll: mattermostPoll, oidcAssignee,
              ...(assignment ? { assignment: { reset: jira.resetAssignee, calls: jira.assignmentCalls,
                ambiguous: assignmentAmbiguous, loseResponse: jira.setAssignmentAmbiguous } } : {}) });
            const issues = await jira.source.query("SELECT fields FROM jira_mock_issues") as
              { fields: Record<string, unknown> }[];
            expect(issues).toHaveLength(mattermostOutcome === "REVOKED" ? 0 : 1);
            for (const issue of issues) {
              expect(issue.fields.labels).toContain("awp");
              expect(issue.fields).not.toHaveProperty("priority");
              expect(issue.fields.assignee).toEqual({ name: "mm-test-assignee" });
            }
            return;
          }
          worker = await startCorporateWorkerHost();
          expect((await fetch(`${await worker.getUrl()}/health/ready`)).status).toBe(200);
          const authorize = async (principalId: string, permission: string) => {
            const scope = { kind: "PROJECT" as const, workspaceId, projectId };
            const result = await source.transaction((manager) =>
              currentAuthority(manager, scope, principalId, permission),
            );
            return {
              actor: result.actor,
              basis: result.basis,
              classificationCeiling: result.classificationCeiling,
              scope,
              authentication: {
                contextRef: "verified:demo-test",
                verifiedAt: new Date().toISOString(),
              },
            };
          };
          const requester = { headers: {}, method: "POST" };
          const guard = new QaSessionGuard({
            authenticate:
              async () =>
              async ({ permission }) =>
                authorize(localPersonaIds["requester.alpha"], permission),
          });
          await guard.canActivate({
            switchToHttp: () => ({ getRequest: () => requester }),
          } as never);
          const controller = qa.get(QaPackController);
          const response = { setHeader: () => {}, status: () => response };
          const draft = await controller.createDraft(
            requester,
            workspaceId,
            projectId,
            {
              schemaVersion: 1,
              title: "DB worker end-to-end",
              requestKind: "feature-validation",
              requestedClassificationKey: "INTERNAL",
              blockers: [],
              dependencies: [],
            },
            response,
          );
          const request = {
            workspaceId,
            projectId,
            authorize: (permission: string) => authorize(admin, permission),
            session: async () => ({ principalId: admin, binding: "demo-test-session" }),
          };
          const fences = new PublishedPilotFence(
            source,
            workspaceId,
            [projectId],
            "qa.request.confirm",
            { component: "api", env },
          );
          const fenceBeforeValidation = await fences.current({ workspaceId, projectId });
          expect(fenceBeforeValidation).toBeDefined();
          const [onboardingBefore] = (await source.query(
            "SELECT current_version,current_stage FROM project_onboarding_headers WHERE workspace_id=$1 AND project_id=$2",
            [workspaceId, projectId],
          )) as { current_version: number; current_stage: string }[];
          if (!onboardingBefore) throw new Error("Expected onboarding before validation");
          const validation = noValidate
            ? undefined
            : await new DurableValidationHttpApplication(source).validate(
                request,
                binding.integrationBindingRef.id,
                {
                  bindingVersion: binding.integrationBindingRef.version,
                  bindingContentHash: binding.integrationBindingRef.contentHash,
                  probeKeys: ["jira-qa-request-authority", "jira-source-context"],
                },
                "demo-validate",
                1,
              );
          if (validation) expect(validation.outcome).toBe("VALID");
          const [onboardingAfter] = (await source.query(
            "SELECT current_version,current_stage FROM project_onboarding_headers WHERE workspace_id=$1 AND project_id=$2",
            [workspaceId, projectId],
          )) as { current_version: number; current_stage: string }[];
          if (draftOnboarding) {
            expect(onboardingBefore.current_stage).toBe("DRAFT");
            expect(onboardingAfter).toMatchObject({
              current_stage: "VALIDATING",
              current_version: onboardingBefore.current_version + 1,
            });
          } else expect(onboardingAfter).toEqual(onboardingBefore);
          expect(await fences.current({ workspaceId, projectId })).toEqual(fenceBeforeValidation);
          await vi.waitFor(
            async () => {
              const rows = await source.query(
                "SELECT operation,semantic_body->>'status' AS status,semantic_body->'safeIssueCodes' AS issue_codes FROM capability_probe_results WHERE workspace_id=$1 AND project_id=$2 AND binding_ref->>'id'=$3::text AND validation_report_ref->>'id'=(SELECT id::text FROM integration_validation_reports WHERE workspace_id=$1 AND project_id=$2 AND subject_kind='BINDING' AND subject_id=$3::uuid ORDER BY created_at DESC,id DESC LIMIT 1) ORDER BY operation",
                [workspaceId, projectId, binding.integrationBindingRef.id],
              );
              expect(rows).toEqual([
                { operation: "request.create", status: "AVAILABLE", issue_codes: [] },
                { operation: "request.read", status: "AVAILABLE", issue_codes: [] },
              ]);
            },
            { timeout: 30_000, interval: 500 },
          );
          if (lostResponse) await jira.setScenario("TIMEOUT_AFTER_EFFECT");
          endpoints.delayCreate = delayCreate;
          // Simulate termination precisely after the real Jira success response and before
          // the connector persists its external ID. No guard, claim, fence or lease is replaced.
          let returnedIssueId: string | undefined;
          if (crashAfterResponse) {
            const recordCreated = vi.spyOn(JiraEffectRepository.prototype, "recordCreated");
            recordCreated.mockImplementation(async (_claim, externalEntityId) => {
              returnedIssueId = externalEntityId;
              throw new Error("TEST_WORKER_INTERRUPTED_BEFORE_RECORD_CREATED");
            });
            restoreRecordCreated = () => recordCreated.mockRestore();
          }
          const confirm = () =>
            controller.confirmDraft(
              requester,
              workspaceId,
              projectId,
              draft.draftId,
              `qa-ui:${draft.draftId}`,
              response,
            );
          expect(mattermostPosts).toHaveLength(0);
          const first = await confirm();
          const replay = await confirm();
          expect(replay.commandId).toBe(first.commandId);
          if (crashAfterResponse) {
            let effectId = "";
            await vi.waitFor(
              async () => {
                expect(returnedIssueId).toBeDefined();
                const effects = (await source.query(
                  `SELECT e.id,e.state,e.external_entity_id,c.state AS command_state,c.result
                   FROM jira_effect_reconciliations e JOIN connector_commands c ON c.id=e.command_id
                   WHERE c.workspace_id=$1 AND c.project_id=$2
                     AND c.payload #>> '{metadata,source,intakeDraftId}'=$3`,
                  [workspaceId, projectId, draft.draftId],
                )) as {
                  id: string;
                  state: string;
                  external_entity_id: string | null;
                  command_state: string;
                  result: unknown;
                }[];
                expect(effects).toHaveLength(1);
                expect(effects[0]).toMatchObject({
                  state: "EFFECT_IN_PROGRESS",
                  external_entity_id: null,
                  command_state: "DISPATCHED",
                  result: null,
                });
                effectId = effects[0]!.id;
                expect(await jira!.createCalls()).toBe(1);
                expect(await jira!.source.query("SELECT id FROM jira_mock_issues")).toEqual([
                  { id: returnedIssueId },
                ]);
              },
              { timeout: 30_000, interval: 250 },
            );
            const oldFence = await fences.current({ workspaceId, projectId });
            expect(oldFence).toBeDefined();
            await worker.close();
            worker = undefined;
            restoreRecordCreated?.();
            restoreRecordCreated = undefined;
            worker = await startCorporateWorkerHost();
            expect((await fetch(`${await worker.getUrl()}/health/ready`)).status).toBe(200);
            const newFence = await fences.current({ workspaceId, projectId });
            expect(newFence).toBeDefined();
            expect(newFence!.runtimeInstanceId).not.toBe(oldFence!.runtimeInstanceId);
            const expectedLine = `code=JIRA_EFFECT_MANUAL_REVIEW_REQUIRED draftSuffix=${draft.draftId.slice(-8).toLowerCase()}`;
            await vi.waitFor(
              async () => {
                const lines = log!.mock.calls.filter(
                  ([message]) =>
                    typeof message === "string" &&
                    message.includes("code=JIRA_EFFECT_MANUAL_REVIEW_REQUIRED"),
                );
                expect(lines.length).toBeGreaterThanOrEqual(1);
                for (const line of lines) expect(line).toEqual([expectedLine]);
                expect(await jira!.createCalls()).toBe(1);
                const effects = await source.query(
                  `SELECT e.state,e.external_entity_id,c.state AS command_state,c.result
                   FROM jira_effect_reconciliations e JOIN connector_commands c ON c.id=e.command_id
                   WHERE e.id=$1`,
                  [effectId],
                );
                expect(effects).toEqual([
                  {
                    state: "EFFECT_IN_PROGRESS",
                    external_entity_id: null,
                    command_state: "QUEUED",
                    result: null,
                  },
                ]);
              },
              { timeout: 150_000, interval: 500 },
            );
            return;
          }
          if (lostResponse) {
            await vi.waitFor(
              async () => {
                const effects = (await source.query(
                  `SELECT e.id,e.state FROM jira_effect_reconciliations e
                   JOIN connector_commands c ON c.id=e.command_id
                   WHERE c.workspace_id=$1 AND c.project_id=$2
                     AND c.payload #>> '{metadata,source,intakeDraftId}'=$3`,
                  [workspaceId, projectId, draft.draftId],
                )) as { id: string; state: string }[];
                expect(effects).toHaveLength(1);
                expect(effects[0]!.state).toBe("AMBIGUOUS");
                expect(await jira!.createCalls()).toBe(1);
              },
              { timeout: 30_000, interval: 500 },
            );
            const expectedLine = `code=JIRA_EFFECT_AMBIGUOUS draftSuffix=${draft.draftId.slice(-8).toLowerCase()}`;
            await vi.waitFor(
              () => {
                const lines = log!.mock.calls.filter(
                  ([message]) =>
                    typeof message === "string" && message.includes("code=JIRA_EFFECT_AMBIGUOUS"),
                );
                expect(lines.length).toBeGreaterThanOrEqual(1);
                for (const line of lines) expect(line).toEqual([expectedLine]);
              },
              { timeout: 15_000, interval: 250 },
            );
            expect(await jira.createCalls()).toBe(1);
            expect(mattermostPosts).toHaveLength(0);
            const issues = await jira.source.query(
              "SELECT fields FROM jira_mock_issues ORDER BY id",
            );
            expect(issues).toHaveLength(1);
            expect((issues[0].fields as { labels: string[] }).labels).toContain(
              `awp-${draft.draftId}`,
            );
            return;
          }
          await vi.waitFor(
            async () => {
              const status = await controller.status(
                requester,
                workspaceId,
                projectId,
                draft.draftId,
              );
              expect(status).toMatchObject({
                external_web_url: expect.stringMatching(
                  /^https:\/\/tasks\.sberdevices\.ru\/browse\/[A-Z][A-Z0-9_]*-[1-9][0-9]*$/u,
                ),
              });
            },
            { timeout: 30_000, interval: 500 },
          );
          expect(await jira.createCalls()).toBe(1);
          if (delayCreate) {
            const rows = await source.query(
              "SELECT e.state,c.state AS command_state FROM jira_effect_reconciliations e JOIN connector_commands c ON c.id=e.command_id WHERE c.id=$1",
              [first.commandId],
            );
            expect(rows).toEqual([{ state: "CONFIRMED", command_state: "CONFIRMED" }]);
          }
          if (mattermostEnabled) {
            await vi.waitFor(() => expect(mattermostPosts).toHaveLength(1), {
              timeout: 30_000,
              interval: 250,
            });
            expect(mattermostPosts[0]).toMatchObject({
              method: "POST",
              path: "/api/v4/posts",
              body: {
                channel_id: "knqa7tsun7fht8stxzh6zifa9o",
                message: expect.stringMatching(
                  /^Создана задача RNDB2C-[1-9][0-9]*: https:\/\/tasks\.sberdevices\.ru\/browse\/RNDB2C-[1-9][0-9]*$/u,
                ),
              },
            });
            const body = mattermostPosts[0]!.body as { message: string };
            const match =
              /^Создана задача (RNDB2C-[1-9][0-9]*): https:\/\/tasks\.sberdevices\.ru\/browse\/(RNDB2C-[1-9][0-9]*)$/u.exec(
                body.message,
              );
            expect(match?.[1]).toBe(match?.[2]);
            expect(body.message).not.toContain("DB worker end-to-end");
            expect(JSON.stringify(body)).not.toMatch(/test-mattermost-token|test-jira-token|@/u);
            if (mattermostLostResponse) {
              await vi.waitFor(
                async () => {
                  const rows = await source.query(
                    "SELECT id,state FROM notification_intents WHERE workspace_id=$1 AND project_id=$2",
                    [workspaceId, projectId],
                  );
                  expect(rows).toHaveLength(1);
                  expect(rows[0].state).toBe("AMBIGUOUS");
                },
                { timeout: 75_000, interval: 500 },
              );
              await vi.waitFor(
                () => {
                  const lines = log!.mock.calls.filter(
                    ([message]) =>
                      typeof message === "string" &&
                      message === "code=MATTERMOST_DELIVERY_AMBIGUOUS",
                  );
                  expect(lines).toEqual([["code=MATTERMOST_DELIVERY_AMBIGUOUS"]]);
                },
                { timeout: 10_000, interval: 250 },
              );
            }
            await secondWorker?.close();
            secondWorker = undefined;
            await worker.close();
            worker = await startCorporateWorkerHost();
            secondWorker = await startCorporateWorkerHost();
            expect((await fetch(`${await worker.getUrl()}/health/ready`)).status).toBe(200);
            expect((await fetch(`${await secondWorker.getUrl()}/health/ready`)).status).toBe(200);
            await expect(confirm()).rejects.toThrow("PILOT_PIN_CONFLICT");
            const commands = await source.query(
              "SELECT id FROM connector_commands WHERE workspace_id=$1 AND project_id=$2 AND operation='request.create' AND payload #>> '{metadata,source,intakeDraftId}'=$3",
              [workspaceId, projectId, draft.draftId],
            );
            expect(commands).toEqual([{ id: first.commandId }]);
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 3000);
            });
            expect(mattermostPosts).toHaveLength(1);
          } else {
            expect(mattermostPosts).toHaveLength(0);
          }
          const issues = await jira.source.query("SELECT fields FROM jira_mock_issues ORDER BY id");
          expect(issues).toHaveLength(1);
          const fields = issues[0].fields as { labels: string[]; description: string };
          expect(fields.labels).toEqual(
            expect.arrayContaining([`awp-${draft.draftId}`, `awp-p-${projectId}`]),
          );
          expect(fields.description).toContain(
            "https://workflow-platform.dev.sberdevices.ru/qa/new?",
          );
          expect(fields.description).not.toContain("localhost");
          if (draftOnboarding) {
            const cohortsBefore = await source.query(
              "SELECT current_version,current_hash FROM pilot_record_headers WHERE workspace_id=$1 AND project_id=$2 AND kind='COHORT'",
              [workspaceId, projectId],
            );
            expect(cohortsBefore).toHaveLength(1);
            await publishGeneratedDevRuntime(source, env, binding);
            expect(
              await source.query(
                "SELECT current_version,current_hash FROM pilot_record_headers WHERE workspace_id=$1 AND project_id=$2 AND kind='COHORT'",
                [workspaceId, projectId],
              ),
            ).toEqual(cohortsBefore);
          }
        } finally {
          await secondWorker?.close();
          await worker?.close();
          restoreRecordCreated?.();
          restoreJiraIssue?.();
          log?.mockRestore();
          await qa?.close();
          await jira?.close();
          await new Promise<void>((resolve) => {
            vault.close(() => resolve());
          });
          await new Promise<void>((resolve) => {
            mattermost.close(() => resolve());
          });
          endpoints.jiraPort = 0;
          endpoints.delayCreate = false;
          endpoints.vaultPort = 0;
          endpoints.mattermostPort = 0;
          await fixture.close();
        }
      },
      240_000,
    );
  },
);
