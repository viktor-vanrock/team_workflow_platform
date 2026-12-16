import { readFileSync } from "node:fs";

import type { DataSource } from "typeorm";

import { pilotContentHash } from "@awp/platform-core";

import { createWorkspaceInstallationDataSource } from "../bootstrap/workspace-installation.ts";
import { parseRuntimeEnvironmentScope } from "../config/environment.ts";
import {
  devJiraOnlyWorker,
  parseDeploymentPolicy,
  qaApiWithoutProvidersDev,
  validateCorporateDatabaseUrl,
} from "./deployment-config.ts";

function workspaceDatabaseUrl(env: NodeJS.ProcessEnv): string {
  if (env.AWP_WORKSPACE_DATABASE_URL && env.AWP_WORKSPACE_DATABASE_URL_FILE)
    throw new Error("WORKSPACE_DATABASE_CONFIGURATION_CONFLICT");
  const value = env.AWP_WORKSPACE_DATABASE_URL ??
    (env.AWP_WORKSPACE_DATABASE_URL_FILE
      ? readFileSync(env.AWP_WORKSPACE_DATABASE_URL_FILE, "utf8").trim()
      : "");
  if (!value || value.length > 100_000) throw new Error("WORKSPACE_CONFIGURATION_INVALID");
  return value;
}

function databaseIdentity(value: string): string {
  try {
    const url = new URL(value);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || url.search || url.hash)
      throw new Error();
    return JSON.stringify([url.hostname, url.port || "5432", url.pathname, url.username, url.password]);
  } catch {
    throw new Error("WORKSPACE_DATABASE_URL_INVALID");
  }
}

export function prepareDevQaDatabase(
  env: NodeJS.ProcessEnv,
  component: "api" | "worker" = "api",
) {
  const allowed = (current: NodeJS.ProcessEnv) => component === "api"
    ? qaApiWithoutProvidersDev({ component, env: current })
    : devJiraOnlyWorker({ component, env: current }) && current.AWP_DEV_WORKER_CONFIG_SOURCE === "DB";
  if (!allowed(env))
    throw new Error("CORPORATE_QA_DATABASE_MODE_DENIED");
  if (parseRuntimeEnvironmentScope(env).scope !== "NON_PROD" || env.AWP_RUNTIME_PROFILE !== "non-local")
    throw new Error("CORPORATE_QA_HOST_PROFILE_DENIED");
  const actualUrl = workspaceDatabaseUrl(env);
  const expectedUrl = env.AWP_DATABASE_URL;
  validateCorporateDatabaseUrl(actualUrl, env, "NON_PROD");
  validateCorporateDatabaseUrl(expectedUrl, env, "NON_PROD");
  if (databaseIdentity(actualUrl) !== databaseIdentity(expectedUrl!))
    throw new Error("CORPORATE_QA_DATABASE_URL_MISMATCH");
  const snapshot = {
    ...env,
    AWP_WORKSPACE_DATABASE_URL: actualUrl,
    AWP_WORKSPACE_DATABASE_URL_FILE: undefined,
  };
  const tls = env.AWP_WORKSPACE_DATABASE_TLS ?? "verify-full";
  const caPath = env.AWP_WORKSPACE_DATABASE_CA_PATH;
  const ca = caPath && tls !== "disable" ? readFileSync(caPath, "utf8") : undefined;
  const source = createWorkspaceInstallationDataSource(snapshot, component === "worker" ? 30_000 : undefined);
  return {
    source,
    assertUnchanged(current: NodeJS.ProcessEnv): void {
      try {
        if (
          !allowed(current) ||
          parseRuntimeEnvironmentScope(current).scope !== "NON_PROD" ||
          current.AWP_RUNTIME_PROFILE !== "non-local" ||
          (current.AWP_WORKSPACE_DATABASE_TLS ?? "verify-full") !== tls ||
          current.AWP_WORKSPACE_DATABASE_CA_PATH !== caPath ||
          (caPath && tls !== "disable" && readFileSync(caPath, "utf8") !== ca) ||
          databaseIdentity(workspaceDatabaseUrl(current)) !== databaseIdentity(actualUrl) ||
          databaseIdentity(current.AWP_DATABASE_URL ?? "") !== databaseIdentity(expectedUrl!)
        ) throw new Error();
        validateCorporateDatabaseUrl(current.AWP_DATABASE_URL, current, "NON_PROD");
      } catch {
        throw new Error("CORPORATE_QA_DATABASE_URL_MISMATCH");
      }
    },
  };
}

export async function loadDevQaDeployment(
  source: DataSource,
  scope: Readonly<{ workspaceId: string; projectId: string }>,
  digest: string,
  env: NodeJS.ProcessEnv,
  component: "api" | "worker" = "api",
) {
  if (!(component === "api"
    ? qaApiWithoutProvidersDev({ component, env })
    : devJiraOnlyWorker({ component, env }) && env.AWP_DEV_WORKER_CONFIG_SOURCE === "DB"))
    throw new Error("CORPORATE_QA_DATABASE_MODE_DENIED");
  if (!/^sha256:[a-f0-9]{64}$/u.test(digest))
    throw new Error("CORPORATE_QA_IMAGE_DIGEST_INVALID");
  const rows = (await source.query(
    `SELECT h.record_id,h.current_version,h.current_hash,r.kind,r.semantic_body,r.content_hash
     FROM pilot_record_headers h JOIN pilot_record_revisions r
       ON r.workspace_id=h.workspace_id AND r.project_id=h.project_id
       AND r.record_id=h.record_id AND r.version=h.current_version
     WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.kind='DEPLOYMENT'
       AND r.semantic_body->'body'->>'imageDigest'=$3 LIMIT 2`,
    [scope.workspaceId, scope.projectId, digest],
  )) as { record_id: string; current_version: number; current_hash: string; kind: string; semantic_body: Record<string, unknown>; content_hash: string }[];
  if (rows.length === 0) throw new Error("CORPORATE_QA_DEPLOYMENT_NOT_FOUND");
  if (rows.length !== 1) throw new Error("CORPORATE_QA_DEPLOYMENT_AMBIGUOUS");
  const row = rows[0]!;
  const record = row.semantic_body;
  if (
    row.kind !== "DEPLOYMENT" || row.current_hash !== row.content_hash ||
    pilotContentHash(record) !== row.content_hash || record.kind !== "DEPLOYMENT" ||
    record.workspaceId !== scope.workspaceId || record.projectId !== scope.projectId ||
    record.id !== row.record_id || record.version !== row.current_version
  ) throw new Error("CORPORATE_QA_DEPLOYMENT_HASH_MISMATCH");
  const deployment = parseDeploymentPolicy(record.body, { component, env });
  if (
    deployment.workspaceId !== scope.workspaceId ||
    !deployment.projectIds.includes(scope.projectId) ||
    deployment.deploymentId !== row.record_id || deployment.version !== row.current_version ||
    deployment.imageDigest !== digest
  ) throw new Error("CORPORATE_QA_DEPLOYMENT_SCOPE_MISMATCH");
  return deployment;
}
