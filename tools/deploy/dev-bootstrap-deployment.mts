import { pilotContentHash, samePilotRef } from "../../packages/platform-core/src/index.ts";
import { workspaceIdentityPolicyDocument } from "../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { parseDeploymentPolicy } from "../../packages/runtime-composition/src/pilot/deployment-config.ts";
import {
  devBootstrapProjectId,
  devBootstrapWorkspaceId,
  generateDevBootstrapPolicies,
} from "./dev-bootstrap-policies.mts";
import { readDevBootstrapWorkspace } from "./dev-bootstrap-workspace.mts";
import { generateDevJiraNetworkPolicy } from "./dev-jira-network-bootstrap.mts";
import type { publishDevJiraProjectBinding } from "./dev-jira-binding.mts";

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
) {
  const jiraNetwork = generateDevJiraNetworkPolicy(env);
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
      connectorBindings: jira ? [{ provider: "jira", ref: jira.ref }] : [],
      endpoints: [
        ...(jira
          ? [
              {
                purpose: "jira",
                url: "https://tasks.sberdevices.ru/rest/api/2/project/RNDB2C",
                allowedOrigin: "https://tasks.sberdevices.ru",
              },
              {
                purpose: "vault",
                url: "https://vault.dev.sberdevices.ru/v1/auth/advosd/login",
                allowedOrigin: "https://vault.dev.sberdevices.ru",
              },
            ]
          : []),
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
