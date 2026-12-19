import { pilotContentHash } from "@awp/platform-core";

import { devMattermostEndpoint } from "./dev-mattermost-policy.ts";

export function devMmDmProbeNetworkPolicy(validUntil: string) {
  const endpoint = devMattermostEndpoint();
  const document = {
    mode: "CORPORATE" as const,
    validUntil,
    deadlineMs: 10_000,
    maximumRequestBytes: 65_536,
    maximumResponseBytes: 65_536,
    endpoints: [
      {
        ...endpoint,
        routes: [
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
      id: "dev-mm-dm-probe-network",
      version: 1,
      contentHash: pilotContentHash(document) as `sha256:${string}`,
    },
  };
}
