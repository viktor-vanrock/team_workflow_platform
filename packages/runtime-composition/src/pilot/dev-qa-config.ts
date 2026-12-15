import { pilotContentHash } from "@awp/platform-core";

import type { DeploymentPolicy } from "./deployment-config.ts";

export const devQaWorkspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
export const devQaProjectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
export const devQaAgentPermission = "work-item.read";
export const devQaServiceIdentity = Object.freeze({
  issuer: "urn:awp:bootstrap",
  subject: "dev-qa-agent",
  serviceKey: "dev-qa-agent",
});

export function buildDevQaConfigs(
  deployment: DeploymentPolicy,
  servicePrincipalId: string,
  env: NodeJS.ProcessEnv = {},
) {
  if (
    deployment.workspaceId !== devQaWorkspaceId ||
    deployment.projectIds.length !== 1 ||
    deployment.projectIds[0] !== devQaProjectId ||
    (deployment.connectorBindings.length !== 0 &&
      !(
        env.AWP_ENVIRONMENT === "NON_PROD" &&
        env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
        deployment.connectorBindings.length === 1 &&
        deployment.connectorBindings[0]?.provider === "jira"
      )) ||
    !servicePrincipalId
  )
    throw new Error("CORPORATE_QA_DEV_CONFIG_SCOPE_INVALID");
  const deploymentPolicyHash = pilotContentHash(deployment);
  return {
    deploymentPolicyHash,
    qaConfig: {
      schemaVersion: 1,
      deploymentPolicyHash,
      readinessPins: [],
      dodPins: [],
      defectPins: [],
      completionPins: [],
      stepUpPermissions: [],
    },
    agentConfig: {
      schemaVersion: 1,
      deploymentPolicyHash,
      projects: [
        {
          workspaceId: deployment.workspaceId,
          projectId: devQaProjectId,
          servicePrincipalId,
          serviceIdentity: devQaServiceIdentity,
          actions: ["facts.read", "work-item.read"].map((action) => ({
            action,
            humanPermission: "work-item.read",
            servicePermission: devQaAgentPermission,
          })),
        },
      ],
    },
  };
}
