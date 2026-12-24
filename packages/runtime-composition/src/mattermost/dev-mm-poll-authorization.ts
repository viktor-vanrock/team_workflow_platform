import { pilotContentHash } from "@awp/platform-core";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import type { VaultSecretMapping, VaultSecretUse } from "../security/vault-secret-resolver.ts";
import {
  devMattermostBotUserId,
  devMattermostChannelId,
  devMattermostCredentialField,
} from "./dev-mattermost-policy.ts";
import { devMmPollingEnabled } from "./dev-mm-poll-policy.ts";

const identifier = /^[a-z0-9]{26}$/u;
export const devMmPollThreadMessage = "ответил в личных сообщениях";

function allowedPage(path: string, channel: string): boolean {
  const prefix = `/api/v4/channels/${channel}/posts?`;
  if (!path.startsWith(prefix)) return false;
  const query = new URLSearchParams(path.slice(prefix.length));
  if (
    [...query.keys()].length !== 2 ||
    query.getAll("page").length !== 1 ||
    query.getAll("per_page").length !== 1 ||
    query.get("per_page") !== "50"
  )
    return false;
  const page = query.get("page");
  return page !== null && /^[0-9]$/u.test(page);
}

export class DevMmPollAuthorization {
  readonly #mappingHash: string;
  #closed = false;

  constructor(
    private readonly env: Readonly<Record<string, string | undefined>>,
    component: string,
    private readonly mapping: VaultSecretMapping,
  ) {
    if (
      component !== "worker" ||
      !devMmPollingEnabled(env) ||
      mapping.use.workspaceId !== devQaWorkspaceId ||
      mapping.use.projectId !== devQaProjectId ||
      mapping.use.purpose !== "CONNECTOR_WRITE" ||
      mapping.field !== devMattermostCredentialField ||
      mapping.mount !== "rndml" ||
      mapping.path !== "team-workflow-platform/workspace" ||
      mapping.secretRef !== "secretref://dev/mattermost-write"
    )
      throw new Error("DEV_MM_POLL_AUTH_DENIED");
    this.#mappingHash = pilotContentHash(mapping);
  }

  authorizeSecret(use: VaultSecretUse, mapping: VaultSecretMapping, signal: AbortSignal): boolean {
    return (
      !this.#closed &&
      devMmPollingEnabled(this.env) &&
      !signal.aborted &&
      pilotContentHash(mapping) === this.#mappingHash &&
      pilotContentHash(use) === pilotContentHash(this.mapping.use)
    );
  }

  authorizeGet(path: string): boolean {
    if (this.#closed || !devMmPollingEnabled(this.env)) return false;
    if (path === "/api/v4/users/me") return true;
    return allowedPage(path, devMattermostChannelId);
  }

  clarificationRead(authorId: string) {
    if (
      this.#closed ||
      !devMmPollingEnabled(this.env) ||
      !identifier.test(authorId) ||
      authorId === devMattermostBotUserId
    )
      throw new Error("DEV_MM_POLL_AUTH_DENIED");
    let phase: "DIRECT" | "IN_FLIGHT" | "READ" | "CLOSED" = "DIRECT";
    let channelId = "";
    const enabled = () => !this.#closed && devMmPollingEnabled(this.env);
    return {
      claimDirect: (method: string, path: string, body: unknown) => {
        if (
          !enabled() ||
          phase !== "DIRECT" ||
          method !== "POST" ||
          path !== "/api/v4/channels/direct" ||
          !Array.isArray(body) ||
          body.length !== 2 ||
          body[0] !== devMattermostBotUserId ||
          body[1] !== authorId
        )
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        phase = "IN_FLIGHT";
      },
      acceptDirectChannel: (value: unknown) => {
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        const channel = value as Record<string, unknown>;
        if (
          !enabled() ||
          phase !== "IN_FLIGHT" ||
          typeof channel.id !== "string" ||
          !identifier.test(channel.id) ||
          channel.type !== "D" ||
          channel.name !== [devMattermostBotUserId, authorId].sort().join("__")
        )
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        channelId = channel.id;
        phase = "READ";
      },
      authorizeGet: (path: string) =>
        enabled() && phase === "READ" && allowedPage(path, channelId),
      close: () => {
        phase = "CLOSED";
        channelId = "";
      },
    };
  }

  clarificationDelivery(authorId: string, channelId: string, promptPostId: string, text: string) {
    if (
      this.#closed ||
      !devMmPollingEnabled(this.env) ||
      !identifier.test(authorId) ||
      authorId === devMattermostBotUserId ||
      !identifier.test(channelId) ||
      !identifier.test(promptPostId) ||
      !text ||
      text.length > 4096
    )
      throw new Error("DEV_MM_POLL_AUTH_DENIED");
    let phase: "DIRECT" | "DIRECT_IN_FLIGHT" | "POST" | "DONE" = "DIRECT";
    const enabled = () => !this.#closed && devMmPollingEnabled(this.env);
    return {
      claim: (method: string, path: string, body: unknown) => {
        if (!enabled() || method !== "POST") throw new Error("DEV_MM_POLL_AUTH_DENIED");
        if (
          phase === "DIRECT" &&
          path === "/api/v4/channels/direct" &&
          Array.isArray(body) &&
          body.length === 2 &&
          body[0] === devMattermostBotUserId &&
          body[1] === authorId
        ) {
          phase = "DIRECT_IN_FLIGHT";
          return;
        }
        if (
          phase !== "POST" ||
          path !== "/api/v4/posts" ||
          !body ||
          typeof body !== "object" ||
          Array.isArray(body)
        )
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        const post = body as Record<string, unknown>;
        if (
          Object.keys(post).sort().join(",") !== "channel_id,message,root_id" ||
          post.channel_id !== channelId ||
          post.root_id !== promptPostId ||
          post.message !== text
        )
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        phase = "DONE";
      },
      acceptDirectChannel: (value: unknown) => {
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        const channel = value as Record<string, unknown>;
        if (
          !enabled() ||
          phase !== "DIRECT_IN_FLIGHT" ||
          channel.id !== channelId ||
          channel.type !== "D" ||
          channel.name !== [devMattermostBotUserId, authorId].sort().join("__")
        )
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        phase = "POST";
      },
      close: () => { phase = "DONE"; },
    };
  }

  directDelivery(authorId: string, channelId: string, text: string) {
    if (this.#closed || !devMmPollingEnabled(this.env) || !identifier.test(authorId) ||
      authorId === devMattermostBotUserId || !identifier.test(channelId) || !text || text.length > 4096)
      throw new Error("DEV_MM_POLL_AUTH_DENIED");
    let phase: "DIRECT" | "DIRECT_IN_FLIGHT" | "POST" | "DONE" = "DIRECT";
    const enabled = () => !this.#closed && devMmPollingEnabled(this.env);
    return {
      claim: (method: string, path: string, body: unknown) => {
        if (!enabled() || method !== "POST") throw new Error("DEV_MM_POLL_AUTH_DENIED");
        if (phase === "DIRECT" && path === "/api/v4/channels/direct" && Array.isArray(body) &&
          body.length === 2 && body[0] === devMattermostBotUserId && body[1] === authorId) {
          phase = "DIRECT_IN_FLIGHT";
          return;
        }
        if (phase !== "POST" || path !== "/api/v4/posts" || !body || typeof body !== "object" || Array.isArray(body))
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        const post = body as Record<string, unknown>;
        if (Object.keys(post).sort().join(",") !== "channel_id,message" || post.channel_id !== channelId || post.message !== text)
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        phase = "DONE";
      },
      acceptDirectChannel: (value: unknown) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("DEV_MM_POLL_AUTH_DENIED");
        const channel = value as Record<string, unknown>;
        if (!enabled() || phase !== "DIRECT_IN_FLIGHT" || channel.id !== channelId || channel.type !== "D" ||
          channel.name !== [devMattermostBotUserId, authorId].sort().join("__"))
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        phase = "POST";
      },
      close: () => { phase = "DONE"; },
    };
  }

  delivery(postId: string, authorId: string, text: string, threadRootId = postId): DevMmPollDeliveryAuthorization {
    if (
      this.#closed ||
      !devMmPollingEnabled(this.env) ||
      !identifier.test(postId) ||
      !identifier.test(threadRootId) ||
      !identifier.test(authorId) ||
      authorId === devMattermostBotUserId ||
      !text ||
      text.length > 4096
    )
      throw new Error("DEV_MM_POLL_AUTH_DENIED");
    return new DevMmPollDeliveryAuthorization(
      () => !this.#closed && devMmPollingEnabled(this.env),
      threadRootId,
      authorId,
      text,
    );
  }

  publicDelivery(postId: string, text: string, threadRootId = postId) {
    if (
      this.#closed ||
      !devMmPollingEnabled(this.env) ||
      this.env.AWP_DEV_HERMES_MM_CHAT_ENABLED !== "true" ||
      !identifier.test(postId) ||
      !identifier.test(threadRootId) ||
      !text ||
      text.length > 4096
    )
      throw new Error("DEV_MM_POLL_AUTH_DENIED");
    let claimed = false;
    return {
      claim: (method: string, path: string, body: unknown) => {
        if (
          claimed ||
          this.#closed ||
          !devMmPollingEnabled(this.env) ||
          this.env.AWP_DEV_HERMES_MM_CHAT_ENABLED !== "true" ||
          method !== "POST" ||
          path !== "/api/v4/posts" ||
          !body ||
          typeof body !== "object" ||
          Array.isArray(body)
        )
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        const post = body as Record<string, unknown>;
        if (
          Object.keys(post).sort().join(",") !== "channel_id,message,root_id" ||
          post.channel_id !== devMattermostChannelId ||
          post.root_id !== threadRootId ||
          post.message !== text
        )
          throw new Error("DEV_MM_POLL_AUTH_DENIED");
        claimed = true;
      },
      close: () => {
        claimed = true;
      },
    };
  }

  close(): void {
    this.#closed = true;
  }
}

class DevMmPollDeliveryAuthorization {
  #phase:
    "DIRECT" | "DIRECT_IN_FLIGHT" | "DM" | "DM_IN_FLIGHT" | "THREAD" | "THREAD_IN_FLIGHT" | "DONE" =
    "DIRECT";
  #channel: string | undefined;
  constructor(
    private readonly enabled: () => boolean,
    private readonly threadRootId: string,
    private readonly authorId: string,
    private readonly text: string,
  ) {}

  claim(method: string, path: string, body: unknown): void {
    if (!this.enabled() || method !== "POST") throw new Error("DEV_MM_POLL_AUTH_DENIED");
    if (
      this.#phase === "DIRECT" &&
      path === "/api/v4/channels/direct" &&
      Array.isArray(body) &&
      body.length === 2 &&
      body[0] === devMattermostBotUserId &&
      body[1] === this.authorId
    ) {
      this.#phase = "DIRECT_IN_FLIGHT";
      return;
    }
    if (path !== "/api/v4/posts" || !body || typeof body !== "object" || Array.isArray(body))
      throw new Error("DEV_MM_POLL_AUTH_DENIED");
    const post = body as Record<string, unknown>;
    if (
      this.#phase === "DM" &&
      Object.keys(post).sort().join(",") === "channel_id,message" &&
      post.channel_id === this.#channel &&
      post.message === this.text
    ) {
      this.#phase = "DM_IN_FLIGHT";
      return;
    }
    if (
      this.#phase === "THREAD" &&
      Object.keys(post).sort().join(",") === "channel_id,message,root_id" &&
      post.channel_id === devMattermostChannelId &&
      post.root_id === this.threadRootId &&
      post.message === devMmPollThreadMessage
    ) {
      this.#phase = "THREAD_IN_FLIGHT";
      return;
    }
    throw new Error("DEV_MM_POLL_AUTH_DENIED");
  }

  acceptDirectChannel(value: unknown): void {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("DEV_MM_POLL_AUTH_DENIED");
    const channel = value as Record<string, unknown>;
    if (
      !this.enabled() ||
      this.#phase !== "DIRECT_IN_FLIGHT" ||
      typeof channel.id !== "string" ||
      !identifier.test(channel.id) ||
      channel.type !== "D" ||
      channel.name !== [devMattermostBotUserId, this.authorId].sort().join("__")
    )
      throw new Error("DEV_MM_POLL_AUTH_DENIED");
    this.#channel = channel.id;
    this.#phase = "DM";
  }

  confirmDm(): void {
    if (!this.enabled() || this.#phase !== "DM_IN_FLIGHT")
      throw new Error("DEV_MM_POLL_AUTH_DENIED");
    this.#phase = "THREAD";
  }
  close(): void {
    this.#phase = "DONE";
  }
}
