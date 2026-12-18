import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import {
  devGitLabEnabled,
  devGitLabEndpoint,
} from "../../packages/runtime-composition/src/pilot/dev-gitlab-network.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import { generateDevJiraNetworkPolicy } from "./dev-jira-network-bootstrap.mts";
import { generateDevMattermostNetworkPolicy } from "./dev-mattermost-network-bootstrap.mts";

export function generateDevGitLabNetworkPolicy(env: NodeJS.ProcessEnv, mattermost: boolean) {
  if (!devGitLabEnabled(env, { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId }))
    throw new Error("DEV_GITLAB_NETWORK_ENVIRONMENT_DENIED");
  const previous = mattermost
    ? generateDevMattermostNetworkPolicy(env)
    : generateDevJiraNetworkPolicy(env);
  const document = {
    ...previous.document,
    endpoints: [...previous.document.endpoints, devGitLabEndpoint()],
  };
  return {
    kind: "NETWORK_POLICY" as const,
    document,
    validUntil: previous.validUntil,
    ref: {
      id: mattermost ? "qa-jira-mattermost-gitlab-network" : "qa-jira-gitlab-network",
      version: 1,
      contentHash: pilotContentHash(document) as `sha256:${string}`,
    },
  };
}
