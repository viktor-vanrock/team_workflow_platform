import type { DataSource } from "typeorm";

import { assertExactRevisionRef, type ExactRevisionRef, pilotContentHash } from "@awp/platform-core";

import { loadDevMmCreatePublishedTarget } from "../jira/dev-mm-create-published-target.ts";
import { integrationConfigurationHash } from "../onboarding/configuration-hash.ts";
import { devMmCreateBindingsAllowed, type DeploymentPolicy } from "./deployment-config.ts";
import { devQaProjectId, devQaWorkspaceId } from "./dev-qa-config.ts";
import { PublishedDeploymentReferences } from "./published-deployment-references.ts";

export async function loadDevMmJiraCreateRefs(input: {
  source: DataSource;
  deployment: DeploymentPolicy;
  env: NodeJS.ProcessEnv;
  component: "api" | "worker";
  qaConnectionRef: ExactRevisionRef;
}) {
  const invalid = () => new Error("DEV_MM_CREATE_REFS_INVALID");
  if (!devMmCreateBindingsAllowed(input.deployment, input.env)) throw invalid();
  const approved = await new PublishedDeploymentReferences(input.source, input.deployment, 5000,
    { component: input.component, env: input.env }).load(input.deployment, AbortSignal.timeout(5000));
  const publications = approved.publications.filter((row) => row.kind === "CONNECTOR_BINDING" &&
    row.ref.id === "mm-jira-create-binding");
  const projects = publications[0]?.document.projects;
  if (publications.length !== 1 || publications[0]!.document.provider !== "jira" ||
    !Array.isArray(projects) || projects.length !== 1 || !projects[0] ||
    typeof projects[0] !== "object" || Array.isArray(projects[0])) throw invalid();
  const project = projects[0] as Record<string, unknown>;
  const bindingRef = project.integrationBindingRef as ExactRevisionRef;
  const profileRef = project.profileRef as ExactRevisionRef;
  const connectionRef = project.connectionRef as ExactRevisionRef;
  try { [bindingRef, profileRef, connectionRef, input.qaConnectionRef].forEach(assertExactRevisionRef); }
  catch { throw invalid(); }
  if (project.projectId !== devQaProjectId || project.connectorKey !== "jira.operational-authority" ||
    project.endpoint !== "https://tasks.sberdevices.ru" ||
    bindingRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149107" ||
    profileRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149106" ||
    [bindingRef, profileRef, connectionRef].some((ref) => ref.version !== 1) ||
    pilotContentHash(connectionRef) !== pilotContentHash(input.qaConnectionRef)) throw invalid();
  return await input.source.transaction("REPEATABLE READ", async (manager) => {
    const rows = await manager.query(`SELECT r.content FROM connector_profile_headers h
      JOIN connector_profile_revisions r ON r.workspace_id=h.workspace_id AND r.header_id=h.id
        AND r.version=h.current_published_version
      WHERE h.workspace_id=$1 AND h.id=$2 AND r.version=$3 AND r.content_hash=$4
        AND r.status='PUBLISHED' FOR SHARE OF h`,
    [devQaWorkspaceId, profileRef.id, profileRef.version, profileRef.contentHash]) as
      { content: Record<string, unknown> }[];
    if (rows.length !== 1 || integrationConfigurationHash("connector_profile", rows[0]!.content) !== profileRef.contentHash)
      throw invalid();
    const mappingRef = rows[0]!.content.mappingRef as ExactRevisionRef;
    try { assertExactRevisionRef(mappingRef); }
    catch { throw invalid(); }
    if (mappingRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149105" || mappingRef.version !== 1)
      throw invalid();
    await loadDevMmCreatePublishedTarget({ source: manager, workspaceId: devQaWorkspaceId,
      profileRef, mappingRef, lock: true });
    return { bindingRef, profileRef, mappingRef, connectionRef };
  });
}
