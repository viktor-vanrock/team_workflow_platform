import { pilotContentHash, samePilotRef } from "../../packages/platform-core/src/index.ts";
import { workspaceIdentityPolicyDocument } from "../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { devMattermostEnabled, devMattermostEndpoint } from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { parseDeploymentPolicy } from "../../packages/runtime-composition/src/pilot/deployment-config.ts";
import { devGitLabEnabled, devGitLabEndpoint } from "../../packages/runtime-composition/src/pilot/dev-gitlab-network.ts";
import {
  devBootstrapProjectId,
  devBootstrapWorkspaceId,
  generateDevBootstrapPolicies,
} from "./dev-bootstrap-policies.mts";
import { readDevBootstrapWorkspace } from "./dev-bootstrap-workspace.mts";
import { generateDevGitLabNetworkPolicy } from "./dev-gitlab-network-bootstrap.mts";
import type { publishDevGitLabConfiguration } from "./dev-gitlab-publication.mts";
import { generateDevJiraAssigneeNetworkPolicy } from "./dev-jira-assignee-network.mts";
import { generateDevJiraAssignmentNetworkPolicy } from "./dev-jira-assignment-network.mts";
import type { publishDevJiraProjectBinding } from "./dev-jira-binding.mts";
import { generateDevJiraNetworkPolicy } from "./dev-jira-network-bootstrap.mts";
import { generateDevMattermostNetworkPolicy } from "./dev-mattermost-network-bootstrap.mts";
import type { publishDevMattermostConfiguration } from "./dev-mattermost-publication.mts";
import { generateDevNetworkDeadlinePolicy } from "./dev-network-deadline-bootstrap.mts";

export function readDevBootstrapImageDigest(env: NodeJS.ProcessEnv): string {
  const imageDigest = env.AWP_RUNTIME_IMAGE_DIGEST?.trim();
  if (!imageDigest) throw new Error("DEV_RUNTIME_BOOTSTRAP_IMAGE_DIGEST_REQUIRED");
  if (!/^sha256:[a-f0-9]{64}$/u.test(imageDigest))
    throw new Error("DEV_RUNTIME_BOOTSTRAP_IMAGE_DIGEST_INVALID");
  return imageDigest;
}

export function generateDevBootstrapDeployment(
  env: NodeJS.ProcessEnv,
  jira?: Awaited<ReturnType<typeof publishDevJiraProjectBinding>>,
  mattermost?: Awaited<ReturnType<typeof publishDevMattermostConfiguration>>,
  gitlab?: Awaited<ReturnType<typeof publishDevGitLabConfiguration>>,
  jiraCreate?: Awaited<ReturnType<typeof publishDevJiraProjectBinding>>,
) {
  if (env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED === "true" && !jiraCreate)
    throw new Error("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
  if (jiraCreate && (!jira || !mattermost || env.AWP_DEV_MM_JIRA_CREATE_ENABLED !== "true" ||
    jira.ref.id !== "qa-jira-binding" || jiraCreate.ref.id !== "mm-jira-create-binding"))
    throw new Error("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
  if (mattermost && (!jira || !devMattermostEnabled(env, { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId })))
    throw new Error("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
  if (gitlab && (!jira || !devGitLabEnabled(env, { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId })))
    throw new Error("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
  const jiraNetwork = jiraCreate ? env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED === "true"
    ? generateDevJiraAssignmentNetworkPolicy(env, Boolean(gitlab))
    : generateDevJiraAssigneeNetworkPolicy(env, true, Boolean(gitlab)) : jira ? generateDevNetworkDeadlinePolicy(env, Boolean(mattermost), Boolean(gitlab)) : gitlab ? generateDevGitLabNetworkPolicy(env, Boolean(mattermost)) : mattermost ? { kind: "NETWORK_POLICY" as const, ...generateDevMattermostNetworkPolicy(env) } : generateDevJiraNetworkPolicy(env);
  const policies = [
    ...generateDevBootstrapPolicies(env).map((policy) =>
      policy.kind === "NETWORK_POLICY" ? jiraNetwork : policy,
    ),
    ...(jira
      ? [
          {
            kind: "CONNECTOR_BINDING" as const,
            ref: jira.ref,
            document: jira.document,
            validUntil: jira.validUntil,
          },
        ]
      : []),
    ...(mattermost ? [{ kind: "CONNECTOR_BINDING" as const, ref: mattermost.ref,
      document: mattermost.document, validUntil: mattermost.validUntil }] : []),
    ...(jiraCreate ? [{ kind: "CONNECTOR_BINDING" as const, ref: jiraCreate.ref,
      document: jiraCreate.document, validUntil: jiraCreate.validUntil }] : []),
    ...(gitlab ? [{ kind: "CONNECTOR_BINDING" as const, ref: gitlab.ref,
      document: gitlab.document, validUntil: gitlab.validUntil }] : []),
  ];
  const imageDigest = readDevBootstrapImageDigest(env);
  const workspace = readDevBootstrapWorkspace(env);
  const identityDocument = workspaceIdentityPolicyDocument(workspace);
  if (pilotContentHash(identityDocument) !== workspace.session.policyRef.contentHash)
    throw new Error("DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_MISMATCH");
  const browser = "https://workflow-platform.dev.sberdevices.ru";
  const identity = "https://sso.sberdevices.ru/realms/sberdevices";
  if (
    workspace.tokens.issuer !== identity ||
    workspace.session.browserOrigin !== browser ||
    workspace.session.callbackUrl !== `${browser}/api/v1/auth/callback`
  )
    throw new Error("DEV_RUNTIME_BOOTSTRAP_WORKSPACE_ENDPOINT_MISMATCH");
  const ref = (kind: string) => {
    const matches = policies.filter((policy) => policy.kind === kind);
    if (matches.length !== 1) throw new Error("DEV_RUNTIME_BOOTSTRAP_SCOPE_INVALID");
    return matches[0]!.ref;
  };
  const deployment = parseDeploymentPolicy(
    {
      schemaVersion: 1,
      deploymentId: "9559a3e5-3b53-5a38-9b8b-50c256ca141b",
      version: 1,
      deploymentProfile: "integration",
      runtimeProfile: "non-local",
      environmentScope: "NON_PROD",
      compositionKey: "qa-jira-gitlab-mattermost-test",
      workspaceId: devBootstrapWorkspaceId,
      projectIds: [devBootstrapProjectId],
      imageDigest,
      artifactMode: "GITLAB_ONLY",
      inputPackageRef: ref("INPUT_PACKAGE"),
      identityPolicyRef: workspace.session.policyRef,
      secretResolverPolicyRef: ref("SECRET_RESOLVER_POLICY"),
      signingPolicyRef: ref("SIGNING_POLICY"),
      telemetryPolicyRef: ref("TELEMETRY_POLICY"),
      networkPolicyRef: ref("NETWORK_POLICY"),
      artifactPolicyRef: ref("ARTIFACT_POLICY"),
      modelPolicyRef: ref("MODEL_POLICY"),
      recoveryPolicyRef: ref("RECOVERY_POLICY"),
      connectorBindings: [
        ...(jira ? [{ provider: "jira", ref: jira.ref }] : []),
        ...(jiraCreate ? [{ provider: "jira", ref: jiraCreate.ref }] : []),
        ...(mattermost ? [{ provider: "mattermost", ref: mattermost.ref }] : []),
        ...(gitlab ? [{ provider: "gitlab", ref: gitlab.ref }] : []),
      ],
      endpoints: [
        ...(jira
          ? [
              {
                purpose: "jira",
                url: "https://tasks.sberdevices.ru",
                allowedOrigin: "https://tasks.sberdevices.ru",
              },
              {
                purpose: "vault",
                url: "https://vault.dev.sberdevices.ru/v1/auth/advosd/login",
                allowedOrigin: "https://vault.dev.sberdevices.ru",
              },
            ]
          : []),
        ...(mattermost ? [{ purpose: "mattermost", url: devMattermostEndpoint().origin,
          allowedOrigin: devMattermostEndpoint().origin }] : []),
        ...(gitlab ? [{ purpose: "gitlab", url: devGitLabEndpoint().origin,
          allowedOrigin: devGitLabEndpoint().origin }] : []),
        { purpose: "browser", url: browser, allowedOrigin: browser },
        { purpose: "callback", url: `${browser}/api/v1/auth/callback`, allowedOrigin: browser },
        { purpose: "identity", url: identity, allowedOrigin: "https://sso.sberdevices.ru" },
      ],
    },
    { component: "api", env },
  );
  if (!samePilotRef(deployment.identityPolicyRef, workspace.session.policyRef))
    throw new Error("DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_MISMATCH");
  return { deployment, policies, identityDocument };
}
