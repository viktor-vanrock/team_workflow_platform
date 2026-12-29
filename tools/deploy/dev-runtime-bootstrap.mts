import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { Ajv } from "ajv/dist/ajv.js";

import {
  pilotContentHash,
  type PilotRecord,
  samePilotRef,
} from "../../packages/platform-core/src/index.ts";
import {
  PilotRepository,
  type RuntimeConfigurationPublication,
  RuntimeConfigurationRepository,
} from "../../packages/platform-persistence-typeorm/src/index.ts";
import { workspaceIdentityPolicyDocument } from "../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import {
  createWorkspaceInstallationDataSource,
  parseDeploymentPolicy,
} from "../../packages/runtime-composition/src/index.ts";
import { devMattermostChannelId, devMattermostEnabled } from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { type DeploymentPolicy, devMmCreateBindingsAllowed } from "../../packages/runtime-composition/src/pilot/deployment-config.ts";
import { devGitLabEnabled } from "../../packages/runtime-composition/src/pilot/dev-gitlab-network.ts";
import { devPilotPrincipalId } from "../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts";
import { buildDevQaConfigs } from "../../packages/runtime-composition/src/pilot/dev-qa-config.ts";
import { loadDevQaPublishedPins } from "../../packages/runtime-composition/src/pilot/dev-qa-jira-refs.ts";
import { ensureDevQaAgentGrants } from "./dev-bootstrap-agent-grants.mts";
import { generateDevBootstrapDeployment } from "./dev-bootstrap-deployment.mts";
import { ensureDevGitLabConnectorGrants, ensureDevJiraConnectorGrants, ensureDevMattermostConnectorGrants } from "./dev-bootstrap-jira-grants.mts";
import { readDevBootstrapSsoCidrs } from "./dev-bootstrap-network.mts";
import { devBootstrapProjectId, devBootstrapWorkspaceId, generateDevBootstrapPolicies } from "./dev-bootstrap-policies.mts";
import { parseDevBootstrapRowVersion } from "./dev-bootstrap-row-version.mts";
import { readDevBootstrapWorkspace } from "./dev-bootstrap-workspace.mts";
import { generateDevCorporateVaultConfig } from "./dev-corporate-vault-config.mts";
import { publishDevGitLabConfiguration } from "./dev-gitlab-publication.mts";
import { publishDevJiraAssigneeNetworkPolicy } from "./dev-jira-assignee-network.mts";
import { generateDevJiraAssignmentNetworkPolicy, publishDevJiraAssignmentNetworkPolicy } from "./dev-jira-assignment-network.mts";
import { publishDevJiraProjectBinding } from "./dev-jira-binding.mts";
import { generateDevJiraNetworkPolicy, publishDevJiraNetworkPolicy } from "./dev-jira-network-bootstrap.mts";
import { publishDevJiraConfiguration } from "./dev-jira-publication.mts";
import { publishDevMattermostMembershipEvidence } from "./dev-mattermost-evidence-publication.mts";
import { generateDevMattermostNetworkPolicy, publishDevMattermostNetworkChain } from "./dev-mattermost-network-bootstrap.mts";
import { publishDevMattermostConfiguration } from "./dev-mattermost-publication.mts";
import { suspendDevMmCreateBinding } from "./dev-mm-create-suspension.mts";
import { publishDevMmDmProbeNetwork } from "./dev-mm-dm-probe-network.mts";
import { publishDevMmPoll } from "./dev-mm-poll-publication.mts";
import { generateDevNetworkDeadlinePolicy, networkDeadlineDiagnosticCode, publishDevNetworkDeadlinePolicy } from "./dev-network-deadline-bootstrap.mts";
import { publishDevPilotCohort } from "./dev-pilot-cohort.mts";
import { publishDevQaPolicies } from "./dev-qa-policy-bootstrap.mts";

export { generateDevBootstrapPolicies } from "./dev-bootstrap-policies.mts";

export function previousDevMmCreateDeployment(policy: DeploymentPolicy, env: NodeJS.ProcessEnv): DeploymentPolicy | undefined {
  if (!devMmCreateBindingsAllowed(policy, env)) return undefined;
  const gitlab = policy.connectorBindings.some((entry) => entry.provider === "gitlab");
  return { ...policy, connectorBindings: policy.connectorBindings.filter((entry) => entry.ref.id !== "mm-jira-create-binding"),
    networkPolicyRef: [gitlab ? "qa-jira-assignee-gitlab-network" : "qa-jira-assignee-network",
      gitlab ? "qa-jira-assignment-gitlab-network" : "qa-jira-assignment-network"].includes(policy.networkPolicyRef.id)
      ? generateDevNetworkDeadlinePolicy(env, true, gitlab).ref : policy.networkPolicyRef };
}

export const devRuntimeBootstrapSteps = [
  "JIRA_NETWORK", "JIRA_CONFIGURATION", "JIRA_BINDING", "JIRA_CREATE_BINDING", "MATTERMOST_EVIDENCE",
  "MATTERMOST_CONFIGURATION", "GITLAB_CONFIGURATION", "JIRA_NETWORK_DEADLINE",
  "DEPLOYMENT_POLICY_REFS", "QA_POLICIES", "RUNTIME_BUNDLE", "PINS_CONFIGURATION",
  "VAULT_CONFIGURATION",
] as const;

const diagnosticCodes = new Set([
  "DEV_JIRA_NETWORK_POLICY_CONFLICT", "DEV_JIRA_NETWORK_POLICY_INVALID",
  "DEV_JIRA_NETWORK_IDENTITY_CONFLICT", "DEV_JIRA_VAULT_CIDR_INVALID",
  "DEV_JIRA_BINDING_CONFLICT", "DEV_JIRA_BINDING_ENVIRONMENT_DENIED", "DEV_JIRA_BINDING_IDENTITY_REQUIRED",
  "DEV_JIRA_BINDING_NETWORK_REQUIRED", "DEV_JIRA_BINDING_PROJECT_REQUIRED", "DEV_JIRA_BINDING_REFERENCE_CONFLICT",
  "DEV_JIRA_PUBLICATION_CONFLICT", "DEV_JIRA_PUBLICATION_ENVIRONMENT_DENIED", "DEV_JIRA_PUBLICATION_IDENTITY_REQUIRED",
  "DEV_JIRA_PUBLICATION_NETWORK_REQUIRED", "DEV_JIRA_PUBLICATION_NOT_READY", "DEV_JIRA_PUBLICATION_PROJECT_REQUIRED",
  "DEV_MATTERMOST_MEMBERSHIP_CONFLICT", "DEV_MATTERMOST_MEMBERSHIP_IDENTITY_REQUIRED",
  "DEV_MATTERMOST_MEMBERSHIP_PROJECT_REQUIRED", "DEV_MATTERMOST_MEMBERSHIP_SCOPE_DENIED",
  "DEV_MATTERMOST_PUBLICATION_ALIAS_INVALID", "DEV_MATTERMOST_PUBLICATION_CONFLICT",
  "DEV_MATTERMOST_PUBLICATION_EVIDENCE_INVALID", "DEV_MATTERMOST_PUBLICATION_IDENTITY_REQUIRED",
  "DEV_MATTERMOST_PUBLICATION_NETWORK_INVALID", "DEV_MATTERMOST_PUBLICATION_PROJECT_REQUIRED",
  "DEV_MATTERMOST_PUBLICATION_SCOPE_DENIED", "DEV_GITLAB_PUBLICATION_CONFLICT",
  "DEV_GITLAB_PUBLICATION_IDENTITY_REQUIRED", "DEV_GITLAB_PUBLICATION_PROJECT_REQUIRED",
  "DEV_QA_POLICY_ENVIRONMENT_DENIED", "DEV_QA_POLICY_IDENTITY_REQUIRED",
  "DEV_QA_POLICY_PROJECT_REQUIRED", "DEV_QA_POLICY_NETWORK_REQUIRED", "DEV_QA_POLICY_CONFLICT",
  "DEV_RUNTIME_BOOTSTRAP_CONFLICT", "DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_CONFLICT",
  "DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_MISMATCH", "DEV_RUNTIME_BOOTSTRAP_SCOPE_INVALID",
  "DEV_RUNTIME_BOOTSTRAP_INVALID", "DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED",
  "DEV_RUNTIME_BOOTSTRAP_QA_IDENTITY_CONFLICT", "RUNTIME_CONFIGURATION_CONFLICT",
  "DEV_MM_CREATE_SUSPENSION_CONFLICT",
  "PILOT_VERSION_CONFLICT", "PILOT_IMMUTABLE_CONFLICT", "23505", "23503", "40001", "40P01",
]);

export async function devRuntimeBootstrapStep<T>(
  step: (typeof devRuntimeBootstrapSteps)[number],
  action: () => T | Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const message = error instanceof Error ? error.message : undefined;
    const rawCode = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const code = networkDeadlineDiagnosticCode(error) ?? (typeof message === "string" && diagnosticCodes.has(message)
      ? message
      : typeof rawCode === "string" && diagnosticCodes.has(rawCode) ? rawCode : "OTHER");
    const errorClass = error instanceof TypeError ? "TypeError"
      : error instanceof RangeError ? "RangeError"
      : error instanceof SyntaxError ? "SyntaxError"
      : error instanceof Error ? "Error" : "OTHER";
    console.error(`DEV_RUNTIME_BOOTSTRAP_STEP step=${step} code=${code} errorClass=${errorClass}`);
    throw error;
  }
}

type Bundle = {
  schemaVersion: 1;
  deploymentPolicy: unknown;
  configurations: { expectedRowVersion: number; publication: RuntimeConfigurationPublication }[];
  deployments: { expectedRowVersion: number; record: PilotRecord }[];
};

/** The protected dev CI job authorizes publication; the service identity is created internally. */
export async function publishDevRuntimeBundle(
  source: ReturnType<typeof createWorkspaceInstallationDataSource>,
  raw: unknown,
  env: NodeJS.ProcessEnv,
  generated = false,
): Promise<{
  agentPrincipalId: string | undefined;
  deployment: ReturnType<typeof parseDeploymentPolicy>;
}> {
  if (env.AWP_ENVIRONMENT !== "NON_PROD" || env.AWP_SUPERADMIN_ENVIRONMENT !== "dev")
    throw new Error("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
  const schema = JSON.parse(
    readFileSync(new URL("./dev-runtime-bootstrap.schema.json", import.meta.url), "utf8"),
  ) as { properties: { configurations: { minItems: number } } };
  const withoutProviders = env.AWP_QA_WITHOUT_PROVIDERS_DEV === "true";
  if (generated && !withoutProviders) throw new Error("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
  if (withoutProviders) schema.properties.configurations.minItems = 9;
  const ajv = new Ajv();
  if (!ajv.validate(schema, raw)) throw new Error("DEV_RUNTIME_BOOTSTRAP_INVALID");
  const bundle = raw as Bundle;
  const policy = parseDeploymentPolicy(
    bundle.deploymentPolicy,
    withoutProviders ? { component: "api", env } : {},
  );
  const devIdentity =
    env.AWP_QA_WITHOUT_PROVIDERS_DEV === "true" ? readDevBootstrapWorkspace(env) : undefined;
  const identityDocument = devIdentity ? workspaceIdentityPolicyDocument(devIdentity) : undefined;
  if (
    devIdentity &&
    (!samePilotRef(policy.identityPolicyRef, devIdentity.session.policyRef) ||
      pilotContentHash(identityDocument) !== devIdentity.session.policyRef.contentHash)
  )
    throw new Error("DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_MISMATCH");
  if (policy.environmentScope !== "NON_PROD" || policy.runtimeProfile !== "non-local")
    throw new Error("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
  const expected = new Map([
    ["INPUT_PACKAGE", policy.inputPackageRef],
    ["IDENTITY_POLICY", policy.identityPolicyRef],
    ["SECRET_RESOLVER_POLICY", policy.secretResolverPolicyRef],
    ["SIGNING_POLICY", policy.signingPolicyRef],
    ["TELEMETRY_POLICY", policy.telemetryPolicyRef],
    ["NETWORK_POLICY", policy.networkPolicyRef],
    ["ARTIFACT_POLICY", policy.artifactPolicyRef],
    ["MODEL_POLICY", policy.modelPolicyRef],
    ["RECOVERY_POLICY", policy.recoveryPolicyRef],
  ]);
  const refs = [...expected.values(), ...policy.connectorBindings.map((entry) => entry.ref)];
  if (
    bundle.configurations.length !== refs.length ||
    new Set(refs.map((ref) => ref.id)).size !== refs.length
  )
    throw new Error("DEV_RUNTIME_BOOTSTRAP_SCOPE_INVALID");
  for (const ref of refs) {
    const matches = bundle.configurations.filter(
      ({ publication }) =>
        publication.ref?.id === ref.id &&
        publication.ref.version === ref.version &&
        publication.ref.contentHash === ref.contentHash,
    );
    const value = matches[0]?.publication;
    const expectedKind =
      [...expected.entries()].find(([, item]) => item.id === ref.id)?.[0] ?? "CONNECTOR_BINDING";
    if (
      matches.length !== 1 ||
      !value ||
      value.kind !== expectedKind ||
      value.workspaceId !== policy.workspaceId ||
      !Array.isArray(value.projectIds) ||
      value.projectIds.length !== policy.projectIds.length ||
      !policy.projectIds.every((id) => value.projectIds.includes(id))
    )
      throw new Error("DEV_RUNTIME_BOOTSTRAP_SCOPE_INVALID");
  }
  if (bundle.deployments.length !== policy.projectIds.length)
    throw new Error("DEV_RUNTIME_BOOTSTRAP_SCOPE_INVALID");
  for (const projectId of policy.projectIds) {
    const selected = bundle.deployments.filter(({ record }) => record.projectId === projectId);
    const record = selected[0]?.record;
    if (
      selected.length !== 1 ||
      !record ||
      record.kind !== "DEPLOYMENT" ||
      record.id !== policy.deploymentId ||
      record.version !== policy.version ||
      record.workspaceId !== policy.workspaceId ||
      pilotContentHash(record.body) !== pilotContentHash(policy)
    )
      throw new Error("DEV_RUNTIME_BOOTSTRAP_SCOPE_INVALID");
  }
  return await source.transaction("SERIALIZABLE", async (manager) => {
    let agentPrincipalId: string | undefined;
    let publishedPolicy = policy;
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      "dev-runtime-bootstrap-service-identity",
    ]);
    const candidate = randomUUID();
    const inserted = (await manager.query(
      "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'urn:awp:bootstrap','dev-runtime-configuration','SERVICE','Dev runtime bootstrap') ON CONFLICT(issuer,subject) DO NOTHING RETURNING id",
      [candidate],
    )) as { id: string }[];
    const identities = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_RUNTIME_BOOTSTRAP_SERVICE_IDENTITY_CONFLICT");
    const actorId = identities[0]!.id;
    if (inserted.length) {
      const correlation = randomUUID();
      await manager.query(
        "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,NULL,clock_timestamp(),$3,'runtime-bootstrap.identity.create','SUCCEEDED','DEV_BOOTSTRAP',$4,$4,NULL,'INTERNAL',$5)",
        [
          randomUUID(),
          policy.workspaceId,
          { kind: "SERVICE", principalId: actorId, serviceKey: "dev-runtime-bootstrap" },
          correlation,
          { issuer: "urn:awp:bootstrap", subject: "dev-runtime-configuration" },
        ],
      );
    }
    if (env.AWP_QA_WITHOUT_PROVIDERS_DEV === "true") {
      await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        "dev-runtime-bootstrap-qa-agent-identity",
      ]);
      const created = (await manager.query(
        "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'urn:awp:bootstrap','dev-qa-agent','SERVICE','Dev QA agent') ON CONFLICT(issuer,subject) DO NOTHING RETURNING id",
        [randomUUID()],
      )) as { id: string }[];
      const agents = (await manager.query(
        "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-qa-agent' FOR SHARE",
      )) as { id: string; kind: string }[];
      if (agents.length !== 1 || agents[0]!.kind !== "SERVICE")
        throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_IDENTITY_CONFLICT");
      agentPrincipalId = agents[0]!.id;
      if (created.length) {
        const correlation = randomUUID();
        await manager.query(
          "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,NULL,clock_timestamp(),$3,'runtime-bootstrap.qa-identity.create','SUCCEEDED','DEV_BOOTSTRAP',$4,$4,NULL,'INTERNAL',$5)",
          [
            randomUUID(),
            policy.workspaceId,
            { kind: "SERVICE", principalId: actorId, serviceKey: "dev-runtime-bootstrap" },
            correlation,
            { principalId: agents[0]!.id, issuer: "urn:awp:bootstrap", subject: "dev-qa-agent" },
          ],
        );
      }
      if (generated) {
        const networkPolicy = bundle.configurations.find(
          ({ publication }) => publication.kind === "NETWORK_POLICY",
        );
        if (policy.projectIds.length !== 1 || !networkPolicy)
          throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_INVALID");
        await ensureDevQaAgentGrants(source, manager, {
          workspaceId: policy.workspaceId,
          projectId: policy.projectIds[0]!,
          principalId: agents[0]!.id,
          actorId,
          validUntil: networkPolicy.publication.validUntil,
        });
        if (
          (policy.connectorBindings.some((entry) => entry.provider === "jira") &&
            policy.connectorBindings.every((entry) => entry.provider === "jira" ||
              entry.provider === "mattermost" && devMattermostEnabled(env, { workspaceId: policy.workspaceId, projectId: policy.projectIds[0]! }) ||
              entry.provider === "gitlab" && devGitLabEnabled(env, { workspaceId: policy.workspaceId, projectId: policy.projectIds[0]! })))
        ) {
          const insertedConnector = (await manager.query(
            "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'urn:awp:bootstrap','dev-jira-connector','SERVICE','Dev Jira demo connector') ON CONFLICT(issuer,subject) DO NOTHING RETURNING id",
            [randomUUID()],
          )) as { id: string }[];
          const connectors = (await manager.query(
            "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-jira-connector' FOR SHARE",
          )) as { id: string; kind: string }[];
          if (connectors.length !== 1 || connectors[0]!.kind !== "SERVICE")
            throw new Error("DEV_RUNTIME_BOOTSTRAP_JIRA_IDENTITY_CONFLICT");
          if (insertedConnector.length) {
            const correlation = randomUUID();
            await manager.query(
              "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'runtime-bootstrap.jira-identity.create','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
              [
                randomUUID(),
                policy.workspaceId,
                policy.projectIds[0],
                { kind: "SERVICE", principalId: actorId, serviceKey: "dev-runtime-bootstrap" },
                correlation,
                { demo: true, principalId: connectors[0]!.id },
              ],
            );
          }
          await ensureDevJiraConnectorGrants(source, manager, {
            workspaceId: policy.workspaceId,
            projectId: policy.projectIds[0]!,
            principalId: connectors[0]!.id,
            actorId,
            validUntil: networkPolicy.publication.validUntil,
            env,
          });
          if (policy.connectorBindings.some((entry) => entry.provider === "mattermost") && devMattermostEnabled(env, { workspaceId: policy.workspaceId, projectId: policy.projectIds[0]! })) {
            const createdMattermost = (await manager.query(
              "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'urn:awp:bootstrap','dev-mattermost-connector','SERVICE','Dev Mattermost demo connector') ON CONFLICT(issuer,subject) DO NOTHING RETURNING id",
              [randomUUID()],
            )) as { id: string }[];
            const identities = (await manager.query(
              "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-mattermost-connector' FOR SHARE",
            )) as { id: string; kind: string }[];
            if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
              throw new Error("DEV_RUNTIME_BOOTSTRAP_MATTERMOST_IDENTITY_CONFLICT");
            if (createdMattermost.length) {
              const correlation = randomUUID();
              await manager.query(
                "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'runtime-bootstrap.mattermost-identity.create','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
                [randomUUID(), policy.workspaceId, policy.projectIds[0],
                  { kind: "SERVICE", principalId: actorId, serviceKey: "dev-runtime-bootstrap" }, correlation,
                  { demo: true, principalId: identities[0]!.id }],
              );
            }
            await ensureDevMattermostConnectorGrants(source, manager, {
              workspaceId: policy.workspaceId, projectId: policy.projectIds[0]!, principalId: identities[0]!.id,
              actorId, validUntil: networkPolicy.publication.validUntil, env,
            });
          }
          if (policy.connectorBindings.some((entry) => entry.provider === "gitlab") && devGitLabEnabled(env, { workspaceId: policy.workspaceId, projectId: policy.projectIds[0]! })) {
            const insertedGitLab = (await manager.query("INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'urn:awp:bootstrap','dev-gitlab-read-connector','SERVICE','Dev GitLab read connector') ON CONFLICT(issuer,subject) DO NOTHING RETURNING id", [randomUUID()])) as { id: string }[];
            const identities = (await manager.query("SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-gitlab-read-connector' FOR SHARE")) as { id: string; kind: string }[];
            if (identities.length !== 1 || identities[0]!.kind !== "SERVICE") throw new Error("DEV_RUNTIME_BOOTSTRAP_GITLAB_IDENTITY_CONFLICT");
            if (insertedGitLab.length) {
              const correlation = randomUUID();
              await manager.query("INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'runtime-bootstrap.gitlab-read-identity.create','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
                [randomUUID(), policy.workspaceId, policy.projectIds[0], { kind: "SERVICE", principalId: actorId, serviceKey: "dev-runtime-bootstrap" }, correlation, { demo: true, principalId: identities[0]!.id }]);
            }
            await ensureDevGitLabConnectorGrants(source, manager, { workspaceId: policy.workspaceId,
              projectId: policy.projectIds[0]!, principalId: identities[0]!.id, actorId,
              validUntil: networkPolicy.publication.validUntil, env });
          }
        }
      }
    }
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-runtime-bootstrap:${policy.workspaceId}`,
    ]);
    const configurations = new RuntimeConfigurationRepository();
    const pilots = new PilotRepository(source);
    for (const { publication: rawPublication, expectedRowVersion } of bundle.configurations) {
      const publication = {
        ...rawPublication,
        ...(devIdentity && rawPublication.kind === "IDENTITY_POLICY"
          ? { document: identityDocument as unknown as RuntimeConfigurationPublication["document"] }
          : {}),
        publishedBy: actorId,
      };
      const heads = (await manager.query(
        "SELECT current_version,current_hash,state,row_version FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
        [publication.workspaceId, publication.ref.id],
      )) as { current_version: number; current_hash: string; state: string; row_version: string | number }[];
      if (heads[0] && heads[0].current_version > publication.ref.version)
        throw new Error("DEV_RUNTIME_BOOTSTRAP_CONFLICT");
      if (
        heads[0]?.current_version === publication.ref.version &&
        (heads[0].current_hash !== publication.ref.contentHash || heads[0].state !== "PUBLISHED")
      )
        throw new Error(
          devIdentity && publication.kind === "IDENTITY_POLICY"
            ? "DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_CONFLICT"
            : "DEV_RUNTIME_BOOTSTRAP_CONFLICT",
        );
      if (
        devIdentity &&
        (generated || publication.kind === "IDENTITY_POLICY") &&
        heads[0]?.current_version === publication.ref.version
      ) {
        try {
          for (const projectId of policy.projectIds) {
            const current = await configurations.current(
              manager,
              { workspaceId: policy.workspaceId, projectId },
              publication.ref,
              publication.kind,
            );
            if (
              current.projectIds.length !== policy.projectIds.length ||
              !policy.projectIds.every((id) => current.projectIds.includes(id)) ||
              pilotContentHash(current.document) !== pilotContentHash(publication.document) ||
              (generated &&
                publication.kind !== "IDENTITY_POLICY" &&
                current.validUntil !== publication.validUntil)
            )
              throw new Error();
          }
        } catch {
          throw new Error(
            publication.kind === "IDENTITY_POLICY"
              ? "DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_CONFLICT"
              : "DEV_RUNTIME_BOOTSTRAP_CONFLICT",
          );
        }
        continue;
      }
      if (
        generated &&
        heads[0] &&
        (heads[0].state !== "PUBLISHED" || heads[0].current_version + 1 !== publication.ref.version)
      )
        throw new Error("DEV_RUNTIME_BOOTSTRAP_CONFLICT");
      await configurations.publish(
        manager,
        publication,
        generated
          ? parseDevBootstrapRowVersion(heads[0]?.row_version ?? 0, "DEV_RUNTIME_BOOTSTRAP_CONFLICT")
          : expectedRowVersion,
      );
      if (!heads.length || heads[0]?.current_version !== publication.ref.version) {
        const correlation = randomUUID();
        await manager.query(
          "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,NULL,clock_timestamp(),$3,'runtime-config.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$4,$4,NULL,'INTERNAL',$5)",
          [
            randomUUID(),
            policy.workspaceId,
            { kind: "SERVICE", principalId: actorId, serviceKey: "dev-runtime-bootstrap" },
            correlation,
            { kind: publication.kind, ref: publication.ref },
          ],
        );
      }
    }
    if (generated && env.AWP_DEV_MM_JIRA_CREATE_ENABLED !== "true" &&
      devMattermostEnabled(env, { workspaceId: policy.workspaceId, projectId: policy.projectIds[0]! }) &&
      policy.connectorBindings.some((entry) => entry.ref.id === "qa-jira-binding"))
      await suspendDevMmCreateBinding({ manager, deployment: policy, env, actorId });
    for (const { record: rawRecord, expectedRowVersion } of bundle.deployments) {
      const { contentHash: _contentHash, ...rawBody } = rawRecord;
      void _contentHash;
      let body = { ...rawBody, actorRef: actorId };
      let record = { ...body, contentHash: pilotContentHash(body) };
      const heads = (await manager.query(
        "SELECT kind,current_version,current_hash,row_version FROM pilot_record_headers WHERE workspace_id=$1 AND project_id=$2 AND record_id=$3 FOR UPDATE",
        [record.workspaceId, record.projectId, record.id],
      )) as {
        kind: string;
        current_version: number;
        current_hash: string;
        row_version: string | number;
      }[];
      if (!generated && heads[0] && heads[0].current_version > record.version)
        throw new Error("DEV_RUNTIME_BOOTSTRAP_CONFLICT");
      let publishExpectedVersion = expectedRowVersion;
      if (generated && heads[0]) {
        const head = heads[0];
        const rows = (await manager.query(
          "SELECT kind,semantic_body,content_hash FROM pilot_record_revisions WHERE workspace_id=$1 AND project_id=$2 AND record_id=$3 AND version=$4",
          [record.workspaceId, record.projectId, record.id, head.current_version],
        )) as {
          kind: string;
          semantic_body: Omit<PilotRecord, "contentHash">;
          content_hash: string;
        }[];
        const current = rows[0];
        if (
          rows.length !== 1 ||
          !current ||
          head.kind !== "DEPLOYMENT" ||
          current.kind !== "DEPLOYMENT" ||
          current.content_hash !== head.current_hash ||
          pilotContentHash(current.semantic_body) !== current.content_hash ||
          current.semantic_body.id !== record.id ||
          current.semantic_body.version !== head.current_version ||
          current.semantic_body.workspaceId !== record.workspaceId ||
          current.semantic_body.projectId !== record.projectId ||
          current.semantic_body.actorRef !== actorId ||
          current.semantic_body.kind !== "DEPLOYMENT"
        )
          throw new Error("DEV_RUNTIME_BOOTSTRAP_CONFLICT");
        const historicalCreateEnv = generated && env.AWP_DEV_MM_JIRA_CREATE_ENABLED !== "true" &&
          devMattermostEnabled(env, { workspaceId: policy.workspaceId, projectId: record.projectId })
          ? { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" } : env;
        const currentPolicy = parseDeploymentPolicy(current.semantic_body.body, {
          component: "api",
          env: historicalCreateEnv,
        });
        const expectedPolicy = {
          ...policy,
          version: head.current_version,
          imageDigest: currentPolicy.imageDigest,
        };
        const samePolicy = pilotContentHash(currentPolicy) === pilotContentHash(expectedPolicy);
        const suspendedPolicy = previousDevMmCreateDeployment(currentPolicy, historicalCreateEnv);
        const suspendingCreate = env.AWP_DEV_MM_JIRA_CREATE_ENABLED !== "true" && suspendedPolicy &&
          pilotContentHash(suspendedPolicy) === pilotContentHash(expectedPolicy);
        const legacyNetwork = generateDevBootstrapPolicies(env).find(
          (item) => item.kind === "NETWORK_POLICY",
        );
        const withoutJira = {
          ...expectedPolicy,
          connectorBindings: [],
          endpoints: expectedPolicy.endpoints.filter(
            (endpoint) => endpoint.purpose !== "jira" && endpoint.purpose !== "vault",
          ),
        };
        const beforeMmCreate = previousDevMmCreateDeployment(expectedPolicy, env);
        const legacyPolicies = [
          ...(beforeMmCreate ? [beforeMmCreate] : []),
          ...(expectedPolicy.networkPolicyRef.id.startsWith("qa-jira-assignment-") ? [{ ...expectedPolicy,
            networkPolicyRef: generateDevJiraAssignmentNetworkPolicy(env,
              expectedPolicy.connectorBindings.some((entry) => entry.provider === "gitlab")).previous.ref }] : []),
          ...(env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED !== "true" && expectedPolicy.networkPolicyRef.id.startsWith("qa-jira-assignee-")
            ? [{ ...expectedPolicy, networkPolicyRef: generateDevJiraAssignmentNetworkPolicy(
                { ...env, AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true" },
                expectedPolicy.connectorBindings.some((entry) => entry.provider === "gitlab")).ref }] : []),
          ...(expectedPolicy.networkPolicyRef.id.startsWith("qa-jira-assignee-") ? [{ ...expectedPolicy,
            networkPolicyRef: generateDevNetworkDeadlinePolicy(env, true,
              expectedPolicy.connectorBindings.some((entry) => entry.provider === "gitlab")).ref }] : []),
          ...(expectedPolicy.connectorBindings.some((entry) => entry.provider === "jira")
            ? [{ ...withoutJira, networkPolicyRef: generateDevNetworkDeadlinePolicy(env,
                expectedPolicy.connectorBindings.some((entry) => entry.provider === "mattermost"),
                expectedPolicy.connectorBindings.some((entry) => entry.provider === "gitlab")).previous.ref },
              { ...expectedPolicy, networkPolicyRef: generateDevNetworkDeadlinePolicy(env,
                expectedPolicy.connectorBindings.some((entry) => entry.provider === "mattermost"),
                expectedPolicy.connectorBindings.some((entry) => entry.provider === "gitlab")).previous.ref }]
            : []),
          withoutJira,
          ...(legacyNetwork ? [{ ...withoutJira, networkPolicyRef: legacyNetwork.ref }] : []),
          ...(devMattermostEnabled(env, { workspaceId: policy.workspaceId, projectId: policy.projectIds[0]! })
            ? [{ ...expectedPolicy, connectorBindings: expectedPolicy.connectorBindings.filter((entry) => entry.provider !== "mattermost"),
              endpoints: expectedPolicy.endpoints.filter((endpoint) => endpoint.purpose !== "mattermost"),
              networkPolicyRef: generateDevNetworkDeadlinePolicy(env, false, false).ref },
              { ...expectedPolicy, connectorBindings: expectedPolicy.connectorBindings.filter((entry) => entry.provider !== "mattermost"),
              endpoints: expectedPolicy.endpoints.filter((endpoint) => endpoint.purpose !== "mattermost"),
              networkPolicyRef: generateDevJiraNetworkPolicy(env).ref },
              { ...withoutJira, endpoints: withoutJira.endpoints.filter((endpoint) => endpoint.purpose !== "mattermost"),
                networkPolicyRef: generateDevJiraNetworkPolicy(env).ref },
              ...(legacyNetwork ? [{ ...withoutJira, endpoints: withoutJira.endpoints.filter((endpoint) => endpoint.purpose !== "mattermost"),
                networkPolicyRef: legacyNetwork.ref }] : [])] : []),
          ...(devGitLabEnabled(env, { workspaceId: policy.workspaceId, projectId: policy.projectIds[0]! }) &&
            expectedPolicy.connectorBindings.some((entry) => entry.provider === "gitlab")
            ? [{ ...expectedPolicy,
              connectorBindings: expectedPolicy.connectorBindings.filter((entry) => entry.provider !== "gitlab"),
              endpoints: expectedPolicy.endpoints.filter((endpoint) => endpoint.purpose !== "gitlab"),
              networkPolicyRef: expectedPolicy.connectorBindings.some((entry) => entry.provider === "mattermost")
                ? generateDevMattermostNetworkPolicy(env).ref : generateDevJiraNetworkPolicy(env).ref },
              { ...expectedPolicy,
                connectorBindings: expectedPolicy.connectorBindings.filter((entry) => entry.provider !== "gitlab"),
                endpoints: expectedPolicy.endpoints.filter((endpoint) => endpoint.purpose !== "gitlab"),
                networkPolicyRef: generateDevNetworkDeadlinePolicy(env,
                  expectedPolicy.connectorBindings.some((entry) => entry.provider === "mattermost"), false).ref }] : []),
        ];
        if (
          !samePolicy && !suspendingCreate &&
          !legacyPolicies.some(
            (legacy) => pilotContentHash(currentPolicy) === pilotContentHash(legacy),
          )
        )
          throw new Error("DEV_RUNTIME_BOOTSTRAP_CONFLICT");
        if (samePolicy && currentPolicy.imageDigest === policy.imageDigest) {
          publishedPolicy = currentPolicy;
          continue;
        }
        publishExpectedVersion = Number(head.row_version);
        if (
          !Number.isSafeInteger(publishExpectedVersion) ||
          publishExpectedVersion !== head.current_version
        )
          throw new Error("DEV_RUNTIME_BOOTSTRAP_CONFLICT");
        publishedPolicy = { ...policy, version: head.current_version + 1 };
        body = {
          ...body,
          version: publishedPolicy.version,
          body: publishedPolicy as unknown as PilotRecord["body"],
        };
        record = { ...body, contentHash: pilotContentHash(body) };
      }
      if (
        heads[0]?.current_version === record.version &&
        heads[0].current_hash !== record.contentHash
      )
        throw new Error("DEV_RUNTIME_BOOTSTRAP_CONFLICT");
      await pilots.publish(record, publishExpectedVersion, manager);
      if (!heads.length || heads[0]?.current_version !== record.version) {
        const correlation = randomUUID();
        await manager.query(
          "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'runtime-deployment.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
          [
            randomUUID(),
            record.workspaceId,
            record.projectId,
            { kind: "SERVICE", principalId: actorId, serviceKey: "dev-runtime-bootstrap" },
            correlation,
            { id: record.id, version: record.version, contentHash: record.contentHash },
          ],
        );
      }
    }
    if (
      generated &&
      policy.connectorBindings.some((entry) => entry.provider === "jira") &&
      policy.connectorBindings.every((entry) => entry.provider === "jira" ||
        entry.provider === "mattermost" && devMattermostEnabled(env, { workspaceId: policy.workspaceId, projectId: policy.projectIds[0]! }) ||
        entry.provider === "gitlab" && devGitLabEnabled(env, { workspaceId: policy.workspaceId, projectId: policy.projectIds[0]! }))
    ) {
      await publishDevPilotCohort(source, manager, {
        workspaceId: policy.workspaceId,
        projectId: policy.projectIds[0]!,
        actorId,
        env,
        demoSet: { memberPrincipalId: devPilotPrincipalId },
      });
    }
    if (generated && !agentPrincipalId)
      throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_IDENTITY_CONFLICT");
    return { agentPrincipalId, deployment: publishedPolicy };
  });
}

export async function publishGeneratedDevRuntime(
  source: ReturnType<typeof createWorkspaceInstallationDataSource>,
  env: NodeJS.ProcessEnv,
  jira?: Awaited<ReturnType<typeof publishDevJiraProjectBinding>>,
  mattermost?: Awaited<ReturnType<typeof publishDevMattermostConfiguration>>,
  gitlab?: Awaited<ReturnType<typeof publishDevGitLabConfiguration>>,
  jiraCreate?: Awaited<ReturnType<typeof publishDevJiraProjectBinding>>,
) {
  if (jira) await devRuntimeBootstrapStep("JIRA_NETWORK_DEADLINE", () =>
    publishDevNetworkDeadlinePolicy(source, env, Boolean(mattermost), Boolean(gitlab)));
  if (jiraCreate) await devRuntimeBootstrapStep("JIRA_NETWORK_DEADLINE", () =>
    publishDevJiraAssigneeNetworkPolicy(source, env, Boolean(gitlab)));
  if (jiraCreate && env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED === "true") await devRuntimeBootstrapStep("JIRA_NETWORK_DEADLINE", () =>
    publishDevJiraAssignmentNetworkPolicy(source, env, Boolean(gitlab)));
  const {
    deployment: requestedDeployment,
    policies,
    identityDocument,
  } = await devRuntimeBootstrapStep("DEPLOYMENT_POLICY_REFS", () =>
    generateDevBootstrapDeployment(env, jira, mattermost, gitlab, jiraCreate));
  if (jira) await devRuntimeBootstrapStep("QA_POLICIES", () => publishDevQaPolicies(source, env));
  const publishedAt = new Date().toISOString();
  const validUntil = policies[0]!.validUntil;
  const projectIds = [...requestedDeployment.projectIds];
  const configurations = [
    ...policies,
    {
      kind: "IDENTITY_POLICY" as const,
      ref: requestedDeployment.identityPolicyRef,
      document: identityDocument as unknown as RuntimeConfigurationPublication["document"],
      validUntil,
    },
  ].map((policy) => ({
    expectedRowVersion: 0,
    publication: {
      schemaVersion: 1 as const,
      workspaceId: requestedDeployment.workspaceId,
      projectIds,
      kind: policy.kind,
      ref: policy.ref,
      document: policy.document,
      publishedBy: requestedDeployment.workspaceId,
      publishedAt,
      validUntil: policy.validUntil,
      correlationId: randomUUID(),
    },
  }));
  const body = {
    schemaVersion: 1 as const,
    kind: "DEPLOYMENT" as const,
    id: requestedDeployment.deploymentId,
    version: requestedDeployment.version,
    workspaceId: requestedDeployment.workspaceId,
    projectId: projectIds[0]!,
    actorRef: requestedDeployment.workspaceId,
    correlationId: randomUUID(),
    createdAt: publishedAt,
    body: requestedDeployment as unknown as PilotRecord["body"],
  };
  const { agentPrincipalId, deployment } = await devRuntimeBootstrapStep("RUNTIME_BUNDLE", () => publishDevRuntimeBundle(
    source,
    {
      schemaVersion: 1,
      deploymentPolicy: requestedDeployment,
      configurations,
      deployments: [
        { expectedRowVersion: 0, record: { ...body, contentHash: pilotContentHash(body) } },
      ],
    },
    env,
    true,
  ));
  const { deploymentPolicyHash, qaConfig, agentConfig } = await devRuntimeBootstrapStep("PINS_CONFIGURATION", async () => {
    if (!agentPrincipalId) throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_IDENTITY_CONFLICT");
    return buildDevQaConfigs(
      deployment,
      agentPrincipalId,
      env,
      deployment.connectorBindings.length
        ? await loadDevQaPublishedPins(source, deployment, env)
        : undefined,
    );
  });
  console.log(`AWP_DEPLOYMENT_CONFIG=${JSON.stringify(deployment)}`);
  console.log(`CORPORATE_QA_CONFIG=${JSON.stringify(qaConfig)}`);
  if (jira)
    console.log(
      `CORPORATE_VAULT_CONFIG=${JSON.stringify(await devRuntimeBootstrapStep("VAULT_CONFIGURATION", () => generateDevCorporateVaultConfig(source, deployment, env)))}`,
    );
  console.log(`CORPORATE_AGENT_CONFIG=${JSON.stringify(agentConfig)}`);
  console.log(`deploymentPolicyHash=${deploymentPolicyHash}`);
  console.log(
    `DEV_RUNTIME_BOOTSTRAP_VALIDITY validUntil=${validUntil} remainingSeconds=${Math.max(0, Math.floor((Date.parse(validUntil) - Date.now()) / 1000))}`,
  );
  return deployment;
}

if (process.argv[1]?.endsWith("dev-runtime-bootstrap.mts")) {
  let source: ReturnType<typeof createWorkspaceInstallationDataSource> | undefined;
  let stage = "ENVIRONMENT";
  try {
    if (
      process.env.AWP_ENVIRONMENT !== "NON_PROD" ||
      process.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev"
    )
      throw new Error("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
    const generate = process.env.AWP_QA_WITHOUT_PROVIDERS_DEV === "true";
    let bundle: unknown;
    if (generate) {
      readDevBootstrapSsoCidrs(process.env);
      generateDevBootstrapDeployment(process.env);
    } else {
      const path = process.env.AWP_DEV_RUNTIME_BOOTSTRAP_PATH;
      if (!path) throw new Error("DEV_RUNTIME_BOOTSTRAP_INPUT_REQUIRED");
      stage = "READ_INPUT";
      const bytes = readFileSync(path);
      if (!bytes.length || bytes.length > 2_000_000)
        throw new Error("DEV_RUNTIME_BOOTSTRAP_INVALID");
      stage = "PARSE_INPUT";
      bundle = JSON.parse(bytes.toString("utf8")) as unknown;
    }
    stage = "DATABASE_CONFIG";
    source = createWorkspaceInstallationDataSource();
    stage = "DATABASE_CONNECT";
    await source.initialize();
    let jira: Awaited<ReturnType<typeof publishDevJiraProjectBinding>> | undefined;
    let jiraCreate: Awaited<ReturnType<typeof publishDevJiraProjectBinding>> | undefined;
    let mattermost: Awaited<ReturnType<typeof publishDevMattermostConfiguration>> | undefined;
    let gitlab: Awaited<ReturnType<typeof publishDevGitLabConfiguration>> | undefined;
    if (generate) {
      stage = "PUBLISH_JIRA_NETWORK";
      const scope = { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId, channelId: devMattermostChannelId };
      const enableMattermost = devMattermostEnabled(process.env, scope);
      const enableCreate = process.env.AWP_DEV_MM_JIRA_CREATE_ENABLED === "true";
      if (enableCreate && (!enableMattermost || process.env.AWP_DEV_HERMES_MM_POLLING_ENABLED !== "true" ||
        process.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED !== "true" || process.env.AWP_DEV_HERMES_MM_AGENT_ENABLED !== "true"))
        throw new Error("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
      await devRuntimeBootstrapStep("JIRA_NETWORK", async () => {
        const selected = generateDevNetworkDeadlinePolicy(process.env, enableMattermost, false);
        const currentNetwork = (await source!.query("SELECT current_version,current_hash FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2", [devBootstrapWorkspaceId, selected.ref.id])) as { current_version: number; current_hash: string }[];
        const jiraOnly = generateDevNetworkDeadlinePolicy(process.env, false, false);
        const currentIsSelected = currentNetwork[0]?.current_version === selected.ref.version && currentNetwork[0]?.current_hash === selected.ref.contentHash;
        const currentIsJiraOnly = currentNetwork[0]?.current_version === jiraOnly.ref.version && currentNetwork[0]?.current_hash === jiraOnly.ref.contentHash;
        if (enableMattermost && currentIsJiraOnly) await publishDevNetworkDeadlinePolicy(source!, process.env, true, false);
        else if (!currentIsSelected && !currentIsJiraOnly) {
          if (enableMattermost) await publishDevMattermostNetworkChain(source!, process.env);
          else await publishDevJiraNetworkPolicy(source!, process.env);
        }
      });
      stage = "PUBLISH_JIRA_CONFIGURATION";
      const refs = await devRuntimeBootstrapStep("JIRA_CONFIGURATION", () => publishDevJiraConfiguration(source!, process.env,
        { includeMattermostCreate: enableCreate }));
      stage = "PUBLISH_JIRA_BINDING";
      jira = await devRuntimeBootstrapStep("JIRA_BINDING", () => publishDevJiraProjectBinding(source!, process.env, refs));
      if (enableCreate) {
        if (!refs.mmCreateMapping || !refs.mmCreateProfile) throw new Error("DEV_RUNTIME_BOOTSTRAP_SCOPE_INVALID");
        jiraCreate = await devRuntimeBootstrapStep("JIRA_CREATE_BINDING", () => publishDevJiraProjectBinding(source!, process.env,
          { connection: refs.connection, mapping: refs.mmCreateMapping!, profile: refs.mmCreateProfile! },
          { kind: "MATTERMOST_CREATE" }));
      }
      if (enableMattermost) {
        stage = "PUBLISH_MATTERMOST_EVIDENCE";
        const evidence = await devRuntimeBootstrapStep("MATTERMOST_EVIDENCE", () => publishDevMattermostMembershipEvidence(source!, process.env, scope));
        stage = "PUBLISH_MATTERMOST_CONFIGURATION";
        mattermost = await devRuntimeBootstrapStep("MATTERMOST_CONFIGURATION", () => publishDevMattermostConfiguration(source!, process.env, evidence.ref));
      }
      if (devGitLabEnabled(process.env, scope)) {
        stage = "PUBLISH_GITLAB_CONFIGURATION";
        gitlab = await devRuntimeBootstrapStep("GITLAB_CONFIGURATION", () => publishDevGitLabConfiguration(source!, process.env, enableMattermost));
      }
    }
    stage = "PUBLISH";
    if (generate) await publishGeneratedDevRuntime(source, process.env, jira, mattermost, gitlab, jiraCreate);
    else await devRuntimeBootstrapStep("RUNTIME_BUNDLE", () => publishDevRuntimeBundle(source!, bundle, process.env));
    if (process.env.AWP_DEV_HERMES_MM_DM_PROBE_ENABLED === "true")
      await publishDevMmDmProbeNetwork(source, process.env);
    if (process.env.AWP_DEV_HERMES_MM_POLLING_ENABLED === "true")
      await publishDevMmPoll(source, process.env);
    console.log("DEV_RUNTIME_BOOTSTRAP_COMPLETED");
  } catch (error) {
    const message =
      error instanceof Error &&
      /^(DEV_RUNTIME_BOOTSTRAP_[A-Z_]+|DEV_JIRA_[A-Z_]+|DEV_PILOT_COHORT_[A-Z_]+|RUNTIME_CONFIGURATION_CONFLICT|PILOT_(VERSION|IMMUTABLE)_CONFLICT)$/u.test(
        error.message,
      )
        ? error.message
        : "DEV_RUNTIME_BOOTSTRAP_FAILED";
    console.error(message);
    const code =
      error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : undefined;
    if (code && /^[A-Z0-9]{1,10}$/u.test(code))
      console.error(`DEV_RUNTIME_BOOTSTRAP_DIAGNOSTIC: stage=${stage} code=${code}`);
    else console.error(`DEV_RUNTIME_BOOTSTRAP_DIAGNOSTIC: stage=${stage}`);
    process.exitCode = 1;
  } finally {
    if (source?.isInitialized) await source.destroy();
  }
}
