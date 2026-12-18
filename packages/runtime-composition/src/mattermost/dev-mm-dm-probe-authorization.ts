import { pilotContentHash } from "@awp/platform-core";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import type { VaultSecretMapping, VaultSecretUse } from "../security/vault-secret-resolver.ts";
import { devMattermostBotUserId, devMattermostCredentialField } from "./dev-mattermost-policy.ts";

export const devMmProbeOperatorId = "ygosncfy1tgczp4fzbgtpp438y";
export const devMmProbeMessage = "проверка связи";

export class DevMmDmProbeAuthorization {
  #phase: "DIRECT" | "DIRECT_IN_FLIGHT" | "POST" | "POST_IN_FLIGHT" | "DONE" = "DIRECT";
  #channelId: string | undefined;
  readonly #mappingHash: string;

  constructor(
    private readonly env: Readonly<Record<string, string | undefined>>,
    component: string,
    private readonly mapping: VaultSecretMapping,
  ) {
    if (
      component !== "worker" ||
      !this.enabled() ||
      mapping.use.workspaceId !== devQaWorkspaceId ||
      mapping.use.projectId !== devQaProjectId ||
      mapping.use.purpose !== "CONNECTOR_WRITE" ||
      mapping.field !== devMattermostCredentialField ||
      mapping.mount !== "rndml" ||
      mapping.path !== "team-workflow-platform/workspace" ||
      mapping.secretRef !== "secretref://dev/mattermost-write"
    )
      throw new Error("DEV_MM_PROBE_AUTH_DENIED");
    this.#mappingHash = pilotContentHash(mapping);
  }

  private enabled(): boolean {
    return (
      this.env.AWP_ENVIRONMENT === "NON_PROD" &&
      this.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
      this.env.AWP_DEV_MATTERMOST_ENABLED === "true" &&
      this.env.AWP_DEV_HERMES_MM_DM_PROBE_ENABLED === "true"
    );
  }

  authorizeSecret(use: VaultSecretUse, mapping: VaultSecretMapping, signal: AbortSignal): boolean {
    return (
      this.enabled() &&
      this.#phase !== "DONE" &&
      !signal.aborted &&
      pilotContentHash(mapping) === this.#mappingHash &&
      pilotContentHash(use) === pilotContentHash(this.mapping.use)
    );
  }

  authorizeRequest(method: string, path: string, body: unknown): boolean {
    if (!this.enabled() || method !== "POST") return false;
    if (this.#phase === "DIRECT")
      return (
        path === "/api/v4/channels/direct" &&
        Array.isArray(body) &&
        body.length === 2 &&
        body[0] === devMattermostBotUserId &&
        body[1] === devMmProbeOperatorId
      );
    if (
      this.#phase !== "POST" ||
      path !== "/api/v4/posts" ||
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    )
      return false;
    const value = body as Record<string, unknown>;
    return (
      Object.keys(value).sort().join(",") === "channel_id,message" &&
      value.channel_id === this.#channelId &&
      value.message === devMmProbeMessage
    );
  }

  claim(method: string, path: string, body: unknown): void {
    if (!this.authorizeRequest(method, path, body)) throw new Error("DEV_MM_PROBE_AUTH_DENIED");
    this.#phase = this.#phase === "DIRECT" ? "DIRECT_IN_FLIGHT" : "POST_IN_FLIGHT";
  }

  acceptDirectChannel(response: unknown): void {
    if (!response || typeof response !== "object" || Array.isArray(response))
      throw new Error("DEV_MM_PROBE_CHANNEL_INVALID");
    const channel = response as Record<string, unknown>;
    const expectedName = [devMattermostBotUserId, devMmProbeOperatorId].sort().join("__");
    if (
      this.#phase !== "DIRECT_IN_FLIGHT" ||
      typeof channel.id !== "string" ||
      !/^[a-z0-9]{26}$/u.test(channel.id) ||
      channel.type !== "D" ||
      channel.name !== expectedName
    )
      throw new Error("DEV_MM_PROBE_CHANNEL_INVALID");
    this.#channelId = channel.id;
    this.#phase = "POST";
  }

  finish(): void {
    this.#phase = "DONE";
  }
}
