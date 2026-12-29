import { randomUUID } from "node:crypto";

import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { createWorkspaceInstallationDataSource } from "../../packages/runtime-composition/src/index.ts";
import { devBootstrapJiraEndpoint, devBootstrapVaultEndpoint } from "./dev-bootstrap-network.mts";
import {
  devBootstrapProjectId,
  devBootstrapWorkspaceId,
  generateDevBootstrapPolicies,
} from "./dev-bootstrap-policies.mts";

export function generateDevJiraNetworkPolicy(env: NodeJS.ProcessEnv) {
  const policies = generateDevBootstrapPolicies(env);
  const base = policies.find((policy) => policy.kind === "NETWORK_POLICY");
  if (!base || !Array.isArray(base.document.endpoints))
    throw new Error("DEV_JIRA_NETWORK_POLICY_INVALID");
  const vault = devBootstrapVaultEndpoint(env);
  if (vault.addressRanges.length !== 1 || vault.addressRanges[0] !== "172.18.0.143/32")
    throw new Error("DEV_JIRA_VAULT_CIDR_INVALID");
  const jira = devBootstrapJiraEndpoint();
  const jiraEndpoint = {
    ...jira,
    routes: jira.routes.filter((route) => route.path !== "/rest/api/2/issue/createmeta"),
  };
  const document = {
    ...base.document,
    endpoints: [...base.document.endpoints, jiraEndpoint, vault],
  };
  const ref = { id: "qa-jira-network", version: 1, contentHash: pilotContentHash(document) as `sha256:${string}` };
  return { kind: "NETWORK_POLICY" as const, ref, document, validUntil: base.validUntil };
}

export async function publishDevJiraNetworkPolicy(
  source: ReturnType<typeof createWorkspaceInstallationDataSource>,
  env: NodeJS.ProcessEnv,
) {
  const { document, ref, validUntil } = generateDevJiraNetworkPolicy(env);
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      "dev-runtime-bootstrap-service-identity",
    ]);
    const inserted = (await manager.query(
      "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'urn:awp:bootstrap','dev-runtime-configuration','SERVICE','Dev runtime bootstrap') ON CONFLICT(issuer,subject) DO NOTHING RETURNING id",
      [randomUUID()],
    )) as { id: string }[];
    const identities = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_JIRA_NETWORK_IDENTITY_CONFLICT");
    const actorId = identities[0]!.id;
    const audit = async (action: string, attributes: Record<string, unknown>) => {
      const correlation = randomUUID();
      await manager.query(
        "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,NULL,clock_timestamp(),$3,$4,'SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
        [
          randomUUID(),
          devBootstrapWorkspaceId,
          { kind: "SERVICE", principalId: actorId, serviceKey: "dev-runtime-bootstrap" },
          action,
          correlation,
          attributes,
        ],
      );
    };
    if (inserted.length)
      await audit("runtime-bootstrap.identity.create", {
        issuer: "urn:awp:bootstrap",
        subject: "dev-runtime-configuration",
      });
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-jira-network:${devBootstrapWorkspaceId}`,
    ]);
    const heads = (await manager.query(
      "SELECT current_version,current_hash,state FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
      [devBootstrapWorkspaceId, ref.id],
    )) as { current_version: number; current_hash: string; state: string }[];
    const repository = new RuntimeConfigurationRepository();
    if (heads.length) {
      if (
        heads.length !== 1 ||
        heads[0]!.current_version !== ref.version ||
        heads[0]!.current_hash !== ref.contentHash ||
        heads[0]!.state !== "PUBLISHED"
      )
        throw new Error("DEV_JIRA_NETWORK_POLICY_CONFLICT");
      const current = await repository.current(
        manager,
        { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId },
        ref,
        "NETWORK_POLICY",
      );
      if (
        current.publishedBy !== actorId ||
        current.validUntil !== validUntil ||
        current.projectIds.length !== 1 ||
        current.projectIds[0] !== devBootstrapProjectId ||
        pilotContentHash(current.document) !== ref.contentHash
      )
        throw new Error("DEV_JIRA_NETWORK_POLICY_CONFLICT");
      return ref;
    }
    await repository.publish(
      manager,
      {
        schemaVersion: 1,
        workspaceId: devBootstrapWorkspaceId,
        projectIds: [devBootstrapProjectId],
        kind: "NETWORK_POLICY",
        ref,
        document,
        publishedBy: actorId,
        publishedAt: new Date().toISOString(),
        validUntil,
        correlationId: randomUUID(),
      },
      0,
    );
    await audit("runtime-config.bootstrap", { kind: "NETWORK_POLICY", ref });
    return ref;
  });
}
