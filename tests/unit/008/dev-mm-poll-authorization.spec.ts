import { expect, it } from "vitest";

import {
  devMattermostBotUserId,
  devMattermostChannelId,
} from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import {
  DevMmPollAuthorization,
  devMmPollThreadMessage,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-authorization.ts";
import type { VaultSecretMapping } from "../../../packages/runtime-composition/src/security/vault-secret-resolver.ts";

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
};
const ref = {
  id: "example",
  version: 1,
  contentHash: `sha256:${"a".repeat(64)}` as `sha256:${string}`,
};
const mapping: VaultSecretMapping = {
  ref,
  secretRef: "secretref://dev/mattermost-write",
  mount: "rndml",
  path: "team-workflow-platform/workspace",
  field: "MATTERMOST_BOT_TOKEN",
  maximumLeaseMs: 1000,
  use: {
    workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
    projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
    servicePrincipalId: "service",
    purpose: "CONNECTOR_WRITE",
    profileRef: ref,
    connectionRef: ref,
    policyRef: ref,
  },
};

it("permits one exact private reply only after confirming the user's direct channel", () => {
  const authorization = new DevMmPollAuthorization(env, "worker", mapping);
  const author = "a".repeat(26);
  const channel = "c".repeat(26);
  const gate = authorization.directDelivery(author, channel, "answer");
  const body = { channel_id: channel, message: "answer" };
  expect(() => gate.claim("POST", "/api/v4/posts", body)).toThrow();
  gate.claim("POST", "/api/v4/channels/direct", [devMattermostBotUserId, author]);
  expect(() => gate.acceptDirectChannel({ id: "d".repeat(26), type: "D", name: [devMattermostBotUserId, author].sort().join("__") })).toThrow();
  gate.acceptDirectChannel({ id: channel, type: "D", name: [devMattermostBotUserId, author].sort().join("__") });
  expect(() => gate.claim("POST", "/api/v4/posts", { ...body, root_id: "e".repeat(26) })).toThrow();
  expect(() => gate.claim("POST", "/api/v4/posts", { ...body, channel_id: "d".repeat(26) })).toThrow();
  gate.claim("POST", "/api/v4/posts", body);
  expect(() => gate.claim("POST", "/api/v4/posts", body)).toThrow();
});

it("requires every dev gate, exact scope, component and secret", () => {
  for (const key of Object.keys(env))
    expect(
      () => new DevMmPollAuthorization({ ...env, [key]: undefined }, "worker", mapping),
    ).toThrow();
  expect(() => new DevMmPollAuthorization(env, "api", mapping)).toThrow();
  expect(() => new DevMmPollAuthorization(env, "worker", { ...mapping, field: "OTHER" })).toThrow();
  expect(
    () =>
      new DevMmPollAuthorization(env, "worker", {
        ...mapping,
        use: { ...mapping.use, projectId: "other" },
      }),
  ).toThrow();
});

it("allows a single exact public reply only with chat enabled", () => {
  const post = "b".repeat(26);
  expect(() =>
    new DevMmPollAuthorization(env, "worker", mapping).publicDelivery(post, "answer"),
  ).toThrow();
  const gate = new DevMmPollAuthorization(
    { ...env, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
    "worker",
    mapping,
  );
  const delivery = gate.publicDelivery(post, "answer");
  const body = { channel_id: devMattermostChannelId, root_id: post, message: "answer" };
  expect(() => delivery.claim("POST", "/api/v4/posts", { ...body, message: "private" })).toThrow();
  expect(() =>
    delivery.claim("POST", "/api/v4/posts", { ...body, channel_id: "c".repeat(26) }),
  ).toThrow();
  expect(() =>
    delivery.claim("POST", "/api/v4/posts", { ...body, root_id: "d".repeat(26) }),
  ).toThrow();
  delivery.claim("POST", "/api/v4/posts", body);
  expect(() => delivery.claim("POST", "/api/v4/posts", body)).toThrow();
});

it("authorizes only the specified original root for a reply in a thread", () => {
  const author = "a".repeat(26);
  const post = "b".repeat(26);
  const channel = "c".repeat(26);
  const root = "d".repeat(26);
  const gate = new DevMmPollAuthorization({ ...env, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" }, "worker", mapping);
  const publicReply = gate.publicDelivery(post, "answer", root);
  expect(() => publicReply.claim("POST", "/api/v4/posts", { channel_id: devMattermostChannelId, root_id: post, message: "answer" })).toThrow();
  publicReply.claim("POST", "/api/v4/posts", { channel_id: devMattermostChannelId, root_id: root, message: "answer" });
  const delivery = gate.delivery(post, author, "answer", root);
  delivery.claim("POST", "/api/v4/channels/direct", [devMattermostBotUserId, author]);
  delivery.acceptDirectChannel({ id: channel, type: "D", name: [devMattermostBotUserId, author].sort().join("__") });
  delivery.claim("POST", "/api/v4/posts", { channel_id: channel, message: "answer" });
  delivery.confirmDm();
  expect(() => delivery.claim("POST", "/api/v4/posts", { channel_id: devMattermostChannelId, root_id: post, message: devMmPollThreadMessage })).toThrow();
  delivery.claim("POST", "/api/v4/posts", { channel_id: devMattermostChannelId, root_id: root, message: devMmPollThreadMessage });
});

it("permits clarification reads only in the verified direct channel", () => {
  const authorization = new DevMmPollAuthorization(env, "worker", mapping);
  const author = "a".repeat(26);
  const channel = "c".repeat(26);
  const gate = authorization.clarificationRead(author);
  const path = `/api/v4/channels/${channel}/posts?page=0&per_page=50`;
  expect(gate.authorizeGet(path)).toBe(false);
  expect(() =>
    gate.claimDirect("POST", "/api/v4/channels/direct", [devMattermostBotUserId, "d".repeat(26)]),
  ).toThrow();
  gate.claimDirect("POST", "/api/v4/channels/direct", [devMattermostBotUserId, author]);
  expect(() => gate.acceptDirectChannel({ id: channel, type: "D", name: "other" })).toThrow();
  gate.acceptDirectChannel({
    id: channel,
    type: "D",
    name: [devMattermostBotUserId, author].sort().join("__"),
  });
  expect(gate.authorizeGet(path)).toBe(true);
  expect(gate.authorizeGet(`/api/v4/channels/${"d".repeat(26)}/posts?page=0&per_page=50`)).toBe(
    false,
  );
  expect(gate.authorizeGet(`${path}&extra=x`)).toBe(false);
  expect(gate.authorizeGet(`${path}&page=1`)).toBe(false);
  expect(gate.authorizeGet(`/api/v4/channels/${channel}/posts?page=10&per_page=50`)).toBe(false);
  gate.close();
  expect(gate.authorizeGet(path)).toBe(false);
});

it("closes the clarification capability when the parent is closed", () => {
  const authorization = new DevMmPollAuthorization(env, "worker", mapping);
  const author = "a".repeat(26);
  const channel = "c".repeat(26);
  const gate = authorization.clarificationRead(author);
  gate.claimDirect("POST", "/api/v4/channels/direct", [devMattermostBotUserId, author]);
  gate.acceptDirectChannel({
    id: channel,
    type: "D",
    name: [devMattermostBotUserId, author].sort().join("__"),
  });
  authorization.close();
  expect(gate.authorizeGet(`/api/v4/channels/${channel}/posts?page=0&per_page=50`)).toBe(false);
});

it("permits exactly one clarification reply in the verified private thread", () => {
  const authorization = new DevMmPollAuthorization(env, "worker", mapping);
  const author = "a".repeat(26);
  const channel = "b".repeat(26);
  const prompt = "c".repeat(26);
  const gate = authorization.clarificationDelivery(author, channel, prompt, "answer");
  gate.claim("POST", "/api/v4/channels/direct", [devMattermostBotUserId, author]);
  expect(() => gate.acceptDirectChannel({ id: "d".repeat(26), type: "D", name: [devMattermostBotUserId, author].sort().join("__") })).toThrow();
  gate.acceptDirectChannel({ id: channel, type: "D", name: [devMattermostBotUserId, author].sort().join("__") });
  expect(() => gate.claim("POST", "/api/v4/posts", { channel_id: devMattermostChannelId, root_id: prompt, message: "answer" })).toThrow();
  const body = { channel_id: channel, root_id: prompt, message: "answer" };
  gate.claim("POST", "/api/v4/posts", body);
  expect(() => gate.claim("POST", "/api/v4/posts", body)).toThrow();
});

it("restricts reads, DM recipient, message, thread and retries", () => {
  const gate = new DevMmPollAuthorization(env, "worker", mapping);
  const path = `/api/v4/channels/${devMattermostChannelId}/posts`;
  expect(gate.authorizeGet("/api/v4/users/me")).toBe(true);
  expect(gate.authorizeGet(`${path}?page=9&per_page=50`)).toBe(true);
  for (const suffix of [
    "?page=10&per_page=50",
    "?page=0&per_page=51",
    "?page=0&per_page=50&token=x",
    "?page=0&page=1&per_page=50",
  ])
    expect(gate.authorizeGet(path + suffix)).toBe(false);
  expect(gate.authorizeGet("/api/v4/users/other")).toBe(false);
  const author = "a".repeat(26),
    post = "b".repeat(26),
    channel = "c".repeat(26);
  const delivery = gate.delivery(post, author, "answer");
  expect(() =>
    delivery.claim("POST", "/api/v4/channels/direct", [devMattermostBotUserId, "d".repeat(26)]),
  ).toThrow();
  delivery.claim("POST", "/api/v4/channels/direct", [devMattermostBotUserId, author]);
  expect(() =>
    delivery.claim("POST", "/api/v4/channels/direct", [devMattermostBotUserId, author]),
  ).toThrow();
  expect(() => delivery.acceptDirectChannel({ id: channel, type: "D", name: "other" })).toThrow();
  delivery.acceptDirectChannel({
    id: channel,
    type: "D",
    name: [devMattermostBotUserId, author].sort().join("__"),
  });
  expect(() =>
    delivery.claim("POST", "/api/v4/posts", { channel_id: channel, message: "other" }),
  ).toThrow();
  expect(() =>
    delivery.claim("POST", "/api/v4/posts", {
      channel_id: devMattermostChannelId,
      message: "answer",
    }),
  ).toThrow();
  delivery.claim("POST", "/api/v4/posts", { channel_id: channel, message: "answer" });
  expect(() =>
    delivery.claim("POST", "/api/v4/posts", { channel_id: channel, message: "answer" }),
  ).toThrow();
  delivery.confirmDm();
  expect(() =>
    delivery.claim("POST", "/api/v4/posts", {
      channel_id: devMattermostChannelId,
      root_id: post,
      message: "answer",
    }),
  ).toThrow();
  delivery.claim("POST", "/api/v4/posts", {
    channel_id: devMattermostChannelId,
    root_id: post,
    message: devMmPollThreadMessage,
  });
  expect(() =>
    delivery.claim("POST", "/api/v4/posts", {
      channel_id: devMattermostChannelId,
      root_id: post,
      message: devMmPollThreadMessage,
    }),
  ).toThrow();
  expect(gate.authorizeSecret(mapping.use, mapping, new AbortController().signal)).toBe(true);
  gate.close();
  expect(gate.authorizeSecret(mapping.use, mapping, new AbortController().signal)).toBe(false);
  expect(gate.authorizeGet("/api/v4/users/me")).toBe(false);
});
