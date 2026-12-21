import { readFileSync } from "node:fs";

export function diagnosticEnvironment(environment, read = readFileSync) {
  if (environment.AWP_DATABASE_URL) return { ...environment };
  if (environment.AWP_WORKSPACE_DATABASE_URL || environment.AWP_WORKSPACE_DATABASE_URL_FILE !== "/vault/secrets/database_url") throw new Error("JIRA_DIAGNOSTIC_DATABASE_DENIED");
  const databaseUrl = read("/vault/secrets/database_url", "utf8").trim();
  if (!databaseUrl) throw new Error("JIRA_DIAGNOSTIC_DATABASE_DENIED");
  return { ...environment, AWP_DATABASE_URL: databaseUrl };
}

export function readOnlyJiraTransport(transport, draftId, limit = 4) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(draftId)) throw new Error("JIRA_DIAGNOSTIC_DENIED");
  const jql = `project = "RNDB2C" AND labels = "awp-${draftId}" AND labels = "awp-p-014a1180-bd9d-4904-9b77-91e917967aaa"`;
  let remaining = limit;
  return async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === "string" ? input : input.url);
    const search = url.pathname === "/rest/api/2/search";
    if (
      (init.method ?? (input instanceof Request ? input.method : "GET")) !== "GET" ||
      init.body != null ||
      url.origin !== "https://tasks.sberdevices.ru" ||
      !["/rest/api/2/project/RNDB2C", "/rest/api/2/search"].includes(url.pathname) ||
      (search && (url.searchParams.get("jql") !== jql || url.searchParams.get("fields") !== "id" || url.searchParams.get("maxResults") !== "2" || [...url.searchParams.keys()].some((key) => !["jql", "fields", "maxResults", "startAt"].includes(key) || url.searchParams.getAll(key).length !== 1) || (url.searchParams.has("startAt") && !/^[0-9]{1,4}$/u.test(url.searchParams.get("startAt"))))) ||
      (!search && url.search !== "") ||
      remaining-- <= 0
    ) throw new Error("JIRA_DIAGNOSTIC_DENIED");
    return await transport(input, { ...init, signal: AbortSignal.timeout(5000) });
  };
}

export async function summarizeLookups(items, lookup) {
  if (!Array.isArray(items) || items.length > 20) throw new Error("JIRA_DIAGNOSTIC_LIMIT");
  const counts = { found: 0, multiple: 0, unconfirmed: 0 };
  for (const item of items) {
    try {
      const result = await lookup(item);
      if (result?.state === "FOUND") counts.found++;
      else if (result?.state === "MULTIPLE") counts.multiple++;
      else counts.unconfirmed++;
    } catch {
      counts.unconfirmed++;
    }
  }
  return counts;
}

let failureStage = "IMPORT";

async function main() {
  const root = "/workspace/packages/runtime-composition/src";
  const runtime = await import(`${root}/index.ts`);
  const { TypeOrmCommandDeliveryStore } = await import("/workspace/packages/platform-persistence-typeorm/src/command-delivery.store.ts");
  failureStage = "ENVIRONMENT";
  if (!runtime.devJiraOnlyWorker({ component: "worker", env: process.env }) || process.env.AWP_DEV_WORKER_CONFIG_SOURCE !== "DB") throw new Error();
  failureStage = "DATABASE_CONFIG";
  const env = diagnosticEnvironment(process.env);
  const options = { component: "worker", env };
  const prepared = runtime.prepareDevQaDatabase(env, "worker");
  const source = prepared.source;
  try {
    failureStage = "DATABASE_CONNECT";
    await source.initialize();
    const workspaceId = runtime.devQaWorkspaceId;
    const projectId = runtime.devQaProjectId;
    failureStage = "DEPLOYMENT";
    const deployment = await runtime.loadDevQaDeployment(source, { workspaceId, projectId }, env.AWP_RUNTIME_IMAGE_DIGEST || "", env, "worker");
    if (deployment.workspaceId !== workspaceId || deployment.projectIds.length !== 1 || deployment.projectIds[0] !== projectId) throw new Error();
    failureStage = "PUBLICATIONS";
    const approved = await new runtime.PublishedDeploymentReferences(source, deployment, 5000, options).load(deployment, AbortSignal.timeout(5000));
    const identity = approved.publications.find((item) => item.kind === "IDENTITY_POLICY")?.document.tokens;
    if (typeof identity?.issuer !== "string" || typeof identity?.audience !== "string") throw new Error();
    failureStage = "RUNTIME_CONFIG";
    const environment = runtime.loadEnvironment({ ...env, AWP_IDENTITY_ISSUER: identity.issuer, AWP_IDENTITY_AUDIENCE: identity.audience, AWP_DEPLOYMENT_CONFIG: JSON.stringify(deployment) }, { component: "worker" });
    prepared.assertUnchanged(env);
    failureStage = "NETWORK_CONFIG";
    const publication = approved.publications.find((item) => item.kind === "NETWORK_POLICY" && item.ref.id === deployment.networkPolicyRef.id);
    if (!publication) throw new Error();
    const ca = env.AWP_CORPORATE_CA_PATH ? readFileSync(env.AWP_CORPORATE_CA_PATH, "utf8") : undefined;
    const network = new runtime.PinnedNetworkTransport({ ...publication.document, ref: publication.ref }, ca ? { tls: { ca } } : {});
    failureStage = "CONNECTOR_CONFIG";
    const config = runtime.parseCorporateVaultConfig(await runtime.generateDevCorporateVaultConfig(source, deployment, env, "worker"), environment, approved.publications, options);
    const connectors = config.connectors.filter((entry) => entry.grant.binding.provider === "JIRA");
    if (connectors.length !== 1) throw new Error();
    const binding = connectors[0].grant.binding;
    const factories = runtime.createCorporateVaultConnectorFactories(source, network, config, undefined, options).factories;
    const delivery = new TypeOrmCommandDeliveryStore(source);
    const query = async (commandId) => await source.transaction(async (manager) => {
      await manager.query("SET TRANSACTION READ ONLY");
      return await manager.query(`SELECT c.id, e.effect_id, e.marker, e.target_hash, e.payload_hash, e.connection_ref, e.profile_ref FROM connector_commands c JOIN jira_effect_reconciliations e ON e.command_id = c.id WHERE c.workspace_id = $1 AND c.project_id = $2 AND c.operation = $3 AND c.capability_key = $4 AND c.state = $5 AND e.state = $6 AND e.external_entity_id IS NULL AND ($7::uuid IS NULL OR c.id = $7::uuid) ORDER BY c.id LIMIT 21`, [workspaceId, projectId, "request.create", "operational-work-item", "QUEUED", "AMBIGUOUS", commandId]);
    });
    failureStage = "QUEUE_READ";
    const rows = await query(null);
    failureStage = "LOOKUP";
    const counts = await summarizeLookups(rows, async (row) => {
      const current = await query(row.id);
      const command = await delivery.load({ workspaceId, projectId, commandId: row.id });
      if (current.length !== 1 || !command || command.status !== "QUEUED" || !command.source?.intakeDraftId || command.effectIdempotencyKey !== current[0].effect_id || current[0].marker !== current[0].effect_id || command.targetHash !== current[0].target_hash || command.payloadHash !== current[0].payload_hash) throw new Error();
      const pins = await runtime.resolveQaJiraRequestCreateConfiguration(source, { workspaceId, projectId, bindingRef: command.bindingRef, profileRef: command.profileRef, environment });
      if (pins.connectionRef.id !== binding.connectionRef.id || pins.connectionRef.version !== binding.connectionRef.version || pins.connectionRef.id !== current[0].connection_ref?.id || pins.connectionRef.version !== current[0].connection_ref?.version || pins.profileRef.id !== current[0].profile_ref?.id || pins.profileRef.version !== current[0].profile_ref?.version) throw new Error();
      const port = runtime.createQaJiraPinnedRequestCreatePort(pins, readOnlyJiraTransport(factories.jiraTransport(binding.ref.id), command.source.intakeDraftId), projectId);
      return await port.lookup(command.effectIdempotencyKey, command.source.intakeDraftId);
    });
    console.log(`DEV_JIRA_SEARCH found=${counts.found} multiple=${counts.multiple} unconfirmed=${counts.unconfirmed}`);
  } finally {
    if (source.isInitialized) await source.destroy();
  }
}

if (process.argv[2] === "--run") main().catch(() => console.log(`DEV_JIRA_SEARCH state=UNAVAILABLE stage=${failureStage}`));
