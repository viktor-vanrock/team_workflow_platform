import { mattermostConnectorManifest } from "../../packages/connector-mattermost/src/manifest.ts";
import {
  devMattermostChannelId,
  devMattermostEnabled,
} from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";

export function resolveDevMattermostProfileAdapter(
  input: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    workspaceId: string;
    projectId: string;
    channelId: string;
    manifestFamily: string;
  }>,
) {
  if (!devMattermostEnabled(input.env, input) || input.channelId !== devMattermostChannelId)
    throw new Error("DEV_MATTERMOST_ADAPTER_SCOPE_DENIED");
  if (
    input.manifestFamily !== "mattermost-v4" ||
    !mattermostConnectorManifest.adapterFamilies.some((family) => family === input.manifestFamily)
  )
    throw new Error("DEV_MATTERMOST_ADAPTER_FAMILY_DENIED");
  return Object.freeze({ adapterFamily: "mattermost-rest-v4", adapterVersion: "1.0.0" });
}
