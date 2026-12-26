import { pilotContentHash } from "@awp/platform-core";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import {
  devMattermostChannelId,
  devMattermostEnabled,
  devMattermostEndpoint,
} from "./dev-mattermost-policy.ts";

export const devMmPollProviderNamespace = "mattermost.dev.hermes-poll";
export const devMmPollConnectionId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149201";
export const devMmPollOperatorPrincipalId = "816449ad-e01d-44da-a2db-2df4622fd45a";
export const devMmPollOperatorUserId = "ygosncfy1tgczp4fzbgtpp438y";
export const devMmPollIntervalMs = 5_000;
export const devMmPollBoundRateSeconds = 15;

export function devMmPollingEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return (
    devMattermostEnabled(env, { workspaceId: devQaWorkspaceId, projectId: devQaProjectId }) &&
    env.AWP_DEV_HERMES_MM_POLLING_ENABLED === "true"
  );
}

export function devMmPollNetworkPolicy(validUntil: string) {
  const document = {
    mode: "CORPORATE" as const,
    validUntil,
    deadlineMs: 10_000,
    maximumRequestBytes: 65_536,
    maximumResponseBytes: 1_048_576,
    endpoints: [
      {
        ...devMattermostEndpoint(),
        routes: [
          {
            path: `/api/v4/channels/${devMattermostChannelId}/posts`,
            match: "EXACT" as const,
            methods: ["GET"],
            queryKeys: ["page", "per_page"],
          },
          { path: "/api/v4/users/me", match: "EXACT" as const, methods: ["GET"], queryKeys: [] },
          {
            path: "/api/v4/channels/direct",
            match: "EXACT" as const,
            methods: ["POST"],
            queryKeys: [],
          },
          { path: "/api/v4/posts", match: "EXACT" as const, methods: ["POST"], queryKeys: [] },
        ],
      },
    ],
  };
  return {
    document,
    ref: {
      id: "dev-mm-poll-network",
      version: 1,
      contentHash: pilotContentHash(document) as `sha256:${string}`,
    },
  };
}

export function devMmClarificationNetworkPolicy(validUntil: string) {
  const document = {
    mode: "CORPORATE" as const,
    validUntil,
    deadlineMs: 10_000,
    maximumRequestBytes: 65_536,
    maximumResponseBytes: 1_048_576,
    endpoints: [
      {
        ...devMattermostEndpoint(),
        routes: [
          {
            path: "/api/v4/channels/",
            match: "PREFIX" as const,
            methods: ["GET"],
            queryKeys: ["page", "per_page"],
          },
          {
            path: "/api/v4/channels/direct",
            match: "EXACT" as const,
            methods: ["POST"],
            queryKeys: [],
          },
        ],
      },
    ],
  };
  return {
    document,
    ref: {
      id: "dev-mm-clarification-network",
      version: 1,
      contentHash: pilotContentHash(document) as `sha256:${string}`,
    },
  };
}
