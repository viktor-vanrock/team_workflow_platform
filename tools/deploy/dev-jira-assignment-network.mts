import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import { generateDevJiraAssigneeNetworkPolicy } from "./dev-jira-assignee-network.mts";

export function generateDevJiraAssignmentNetworkPolicy(env: NodeJS.ProcessEnv, gitlab: boolean) {
  if (env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED !== "true")
    throw new Error("DEV_JIRA_ASSIGNMENT_NETWORK_SCOPE_DENIED");
  const previous = generateDevJiraAssigneeNetworkPolicy(env, true, gitlab);
  const endpoints = previous.document.endpoints.map((endpoint) =>
    endpoint.origin === "https://tasks.sberdevices.ru"
      ? {
          ...endpoint,
          routes: [
            ...endpoint.routes,
            {
              path: "/rest/api/2/issue/",
              match: "PREFIX" as const,
              methods: ["PUT"],
              queryKeys: [],
            },
          ],
        }
      : endpoint,
  );
  if (
    endpoints.filter((endpoint) => endpoint.origin === "https://tasks.sberdevices.ru").length !== 1
  )
    throw new Error("DEV_JIRA_ASSIGNMENT_NETWORK_INVALID");
  const document = { ...previous.document, endpoints };
  const ref = {
    id: gitlab ? "qa-jira-assignment-gitlab-network" : "qa-jira-assignment-network",
    version: 1,
    contentHash: pilotContentHash(document) as `sha256:${string}`,
  };
  return {
    kind: "NETWORK_POLICY" as const,
    previous,
    document,
    ref,
    validUntil: previous.validUntil,
  };
}

export async function publishDevJiraAssignmentNetworkPolicy(
  source: DataSource,
  env: NodeJS.ProcessEnv,
  gitlab: boolean,
) {
  const { previous, document, ref, validUntil } = generateDevJiraAssignmentNetworkPolicy(
    env,
    gitlab,
  );
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-jira-network:${devBootstrapWorkspaceId}`,
    ]);
    const actors = (await manager.query(
      "SELECT id FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' AND kind='SERVICE' FOR SHARE",
    )) as { id: string }[];
    if (actors.length !== 1) throw new Error("DEV_JIRA_ASSIGNMENT_NETWORK_IDENTITY_INVALID");
    const actor = actors[0]!.id;
    const heads = (await manager.query(
      "SELECT current_version,current_hash,state,kind FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
      [devBootstrapWorkspaceId, ref.id],
    )) as { current_version: number; current_hash: string; state: string; kind: string }[];
    const head = heads[0];
    if (
      heads.length > 1 ||
      (head &&
        (head.kind !== "NETWORK_POLICY" ||
          head.state !== "PUBLISHED" ||
          head.current_version !== ref.version ||
          head.current_hash !== ref.contentHash))
    )
      throw new Error("DEV_JIRA_ASSIGNMENT_NETWORK_CONFLICT");
    const repository = new RuntimeConfigurationRepository();
    const scope = { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId };
    for (const expected of head ? [previous.ref, ref] : [previous.ref]) {
      const current = await repository.current(manager, scope, expected, "NETWORK_POLICY");
      if (
        current.publishedBy !== actor ||
        current.validUntil !== validUntil ||
        current.projectIds.length !== 1 ||
        current.projectIds[0] !== devBootstrapProjectId ||
        pilotContentHash(current.document) !== expected.contentHash
      )
        throw new Error("DEV_JIRA_ASSIGNMENT_NETWORK_CONFLICT");
    }
    if (head) return ref;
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
        publishedBy: actor,
        publishedAt: new Date().toISOString(),
        validUntil,
        correlationId: correlation,
      },
      0,
    );
    await manager.query(
      "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,NULL,clock_timestamp(),$3,'runtime-config.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$4,$4,NULL,'INTERNAL',$5)",
      [
        randomUUID(),
        devBootstrapWorkspaceId,
        { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
        correlation,
        { kind: "NETWORK_POLICY", ref },
      ],
    );
    return ref;
  });
}
