import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { devMmDmProbeNetworkPolicy } from "../../packages/runtime-composition/src/mattermost/dev-mm-dm-probe-policy.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import { readDevBootstrapWorkspace } from "./dev-bootstrap-workspace.mts";

export async function publishDevMmDmProbeNetwork(source: DataSource, env: NodeJS.ProcessEnv) {
  if (
    env.AWP_ENVIRONMENT !== "NON_PROD" ||
    env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
    env.AWP_DEV_MATTERMOST_ENABLED !== "true" ||
    env.AWP_DEV_HERMES_MM_DM_PROBE_ENABLED !== "true"
  )
    throw new Error("DEV_MM_PROBE_POLICY_DENIED");
  const validUntil = readDevBootstrapWorkspace(env).network.validUntil;
  if (typeof validUntil !== "string" || Date.parse(validUntil) <= Date.now())
    throw new Error("DEV_MM_PROBE_POLICY_DENIED");
  const { document, ref } = devMmDmProbeNetworkPolicy(validUntil);
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-mm-dm-probe:${devBootstrapWorkspaceId}`,
    ]);
    const identities = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_MM_PROBE_POLICY_DENIED");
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
        throw new Error("DEV_MM_PROBE_POLICY_CONFLICT");
      const current = await repository.current(
        manager,
        { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId },
        ref,
        "NETWORK_POLICY",
      );
      if (
        current.publishedBy !== identities[0]!.id ||
        pilotContentHash(current.document) !== ref.contentHash
      )
        throw new Error("DEV_MM_PROBE_POLICY_CONFLICT");
      return ref;
    }
    const correlation = randomUUID();
    await repository.publish(
      manager,
      {
        schemaVersion: 1,
        workspaceId: devBootstrapWorkspaceId,
        projectIds: [devBootstrapProjectId],
        kind: "NETWORK_POLICY",
        ref,
        document,
        publishedBy: identities[0]!.id,
        publishedAt: new Date().toISOString(),
        validUntil,
        correlationId: correlation,
      },
      0,
    );
    await manager.query(
      "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'runtime-config.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$1,$1,NULL,'INTERNAL',$5)",
      [
        correlation,
        devBootstrapWorkspaceId,
        devBootstrapProjectId,
        { kind: "SERVICE", principalId: identities[0]!.id, serviceKey: "dev-runtime-bootstrap" },
        { kind: "NETWORK_POLICY", ref },
      ],
    );
    return ref;
  });
}
