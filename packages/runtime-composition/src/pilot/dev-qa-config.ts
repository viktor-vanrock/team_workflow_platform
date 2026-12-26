import {
  assertExactRevisionRef,
  type ExactRevisionRef,
  pilotContentHash,
} from "@awp/platform-core";

import { devMmCreateBindingsAllowed, type DeploymentPolicy } from "./deployment-config.ts";

export const devQaWorkspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
export const devQaProjectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
export const devQaAgentPermission = "work-item.read";
export const devQaServiceIdentity = Object.freeze({
  issuer: "urn:awp:bootstrap",
  subject: "dev-qa-agent",
  serviceKey: "dev-qa-agent",
});

export interface DevQaPublishedPins {
  readonly bindingRef: ExactRevisionRef;
  readonly profileRef: ExactRevisionRef;
  readonly mappingRef: ExactRevisionRef;
  readonly connectionRef: ExactRevisionRef;
  readonly contextRef: ExactRevisionRef;
  readonly riskPolicyRef: ExactRevisionRef;
  readonly authorityScopeKey: string;
  readonly externalProjectId: string;
  readonly externalIssueTypeId: string;
  readonly maximumProjectionAgeMs: number;
}

export function buildDevQaConfigs(
  deployment: DeploymentPolicy,
  servicePrincipalId: string,
  env: NodeJS.ProcessEnv = {},
  pins?: DevQaPublishedPins,
) {
  if (
    deployment.workspaceId !== devQaWorkspaceId ||
    deployment.projectIds.length !== 1 ||
    deployment.projectIds[0] !== devQaProjectId ||
    (deployment.connectorBindings.length !== 0 &&
      !(
        env.AWP_ENVIRONMENT === "NON_PROD" &&
        env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
        (deployment.connectorBindings.filter((entry) => entry.provider === "jira").length === 1 ||
          devMmCreateBindingsAllowed(deployment, env)) &&
        deployment.connectorBindings.filter((entry) => entry.provider === "mattermost").length <= 1 &&
        deployment.connectorBindings.filter((entry) => entry.provider === "gitlab").length <= 1 &&
        deployment.connectorBindings.every((entry) => entry.provider === "jira" ||
          entry.provider === "mattermost" && env.AWP_DEV_MATTERMOST_ENABLED === "true" ||
          entry.provider === "gitlab" && env.AWP_DEV_GITLAB_ENABLED === "true" && entry.ref.id === "qa-gitlab-read-binding")
      )) ||
    !servicePrincipalId
  )
    throw new Error("CORPORATE_QA_DEV_CONFIG_SCOPE_INVALID");
  const hasBinding = deployment.connectorBindings.length !== 0;
  if (hasBinding !== Boolean(pins)) throw new Error("CORPORATE_QA_DEV_PINS_REQUIRED");
  if (pins) {
    [
      pins.bindingRef,
      pins.profileRef,
      pins.mappingRef,
      pins.connectionRef,
      pins.contextRef,
      pins.riskPolicyRef,
    ].forEach(assertExactRevisionRef);
    if (
      pins.authorityScopeKey !== "qa.demo" ||
      pins.externalProjectId !== "20803" ||
      pins.externalIssueTypeId !== "10000" ||
      !Number.isSafeInteger(pins.maximumProjectionAgeMs) ||
      pins.maximumProjectionAgeMs < 1 ||
      pins.maximumProjectionAgeMs > 3_600_000
    )
      throw new Error("CORPORATE_QA_DEV_PINS_INVALID");
  }
  const scope = { workspaceId: devQaWorkspaceId, projectId: devQaProjectId };
  const chain = pins && {
    profileRef: pins.profileRef,
    mappingRef: pins.mappingRef,
    connectionRef: pins.connectionRef,
  };
  const deploymentPolicyHash = pilotContentHash(deployment);
  return {
    deploymentPolicyHash,
    qaConfig: {
      schemaVersion: 1,
      deploymentPolicyHash,
      readinessPins: pins
        ? [
            {
              ...scope,
              bindingRef: pins.bindingRef,
              profileRef: pins.profileRef,
              connectionRef: pins.connectionRef,
              contextRef: pins.contextRef,
              freshnessPolicyRef: pins.profileRef,
              maximumProjectionAgeMs: pins.maximumProjectionAgeMs,
              authorityScopeKey: pins.authorityScopeKey,
            },
          ]
        : [],
      dodPins: pins
        ? [{ ...scope, contextRef: pins.contextRef, riskPolicyRef: pins.riskPolicyRef }]
        : [],
      defectPins:
        pins && chain
          ? [
              {
                ...scope,
                bindingRef: pins.bindingRef,
                destination: chain,
                requestAuthority: chain,
                authorityScopeKey: pins.authorityScopeKey,
                externalProjectId: pins.externalProjectId,
                externalIssueTypeId: pins.externalIssueTypeId,
                maximumClassificationKey: "INTERNAL",
              },
            ]
          : [],
      completionPins: pins
        ? [
            {
              ...scope,
              bindingRef: pins.bindingRef,
              profileRef: pins.profileRef,
              mappingRef: pins.mappingRef,
              connectionRef: pins.connectionRef,
              authorityScopeKey: pins.authorityScopeKey,
              externalProjectId: pins.externalProjectId,
              maximumClassificationKey: "INTERNAL",
              maximumProjectionAgeMs: pins.maximumProjectionAgeMs,
              allowedFromStates: ["READY" as const],
            },
          ]
        : [],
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
