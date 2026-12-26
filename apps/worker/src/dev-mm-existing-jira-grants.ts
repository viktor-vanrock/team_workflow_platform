import { devMmCreateBindingsAllowed, pilotContentHash, type CorporateConnectorGrant,
  type DeploymentPolicy } from "@awp/runtime-composition";

export function devMmExistingJiraGrants(input: {
  grants: readonly CorporateConnectorGrant[];
  deployment: DeploymentPolicy;
  env: Readonly<Record<string, string | undefined>>;
}): readonly CorporateConnectorGrant[] {
  if (!devMmCreateBindingsAllowed(input.deployment, input.env)) return input.grants;
  const jira = input.grants.filter(({ binding }) => binding.provider === "JIRA");
  const qa = jira.filter(({ binding }) => binding.ref.id === "0f8d6676-95bd-4fc2-bda8-bf6d9f149104");
  const create = jira.filter(({ binding }) => binding.ref.id === "0f8d6676-95bd-4fc2-bda8-bf6d9f149107");
  if (jira.length !== 2 || qa.length !== 1 || create.length !== 1 ||
    qa[0]!.binding.workspaceId !== input.deployment.workspaceId ||
    create[0]!.binding.workspaceId !== input.deployment.workspaceId ||
    qa[0]!.binding.projectId !== input.deployment.projectIds[0] ||
    create[0]!.binding.projectId !== input.deployment.projectIds[0] ||
    pilotContentHash(qa[0]!.binding.connectionRef) !== pilotContentHash(create[0]!.binding.connectionRef))
    throw new Error("DEV_MM_EXISTING_JIRA_GRANTS_INVALID");
  return input.grants.filter((grant) => grant !== create[0]);
}
