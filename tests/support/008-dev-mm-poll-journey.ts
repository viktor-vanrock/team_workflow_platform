import type { DataSource } from "typeorm";
import { expect } from "vitest";

import {
  devMattermostBotUserId,
  devMattermostChannelId,
} from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { DevMmPollAuthorization } from "../../packages/runtime-composition/src/mattermost/dev-mm-poll-authorization.ts";
import { createDevMmPollLoop } from "../../packages/runtime-composition/src/mattermost/dev-mm-poll-loop.ts";
import { devMmPollOperatorUserId } from "../../packages/runtime-composition/src/mattermost/dev-mm-poll-policy.ts";
import { DevMmPollStore } from "../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts";
import type { VaultSecretMapping } from "../../packages/runtime-composition/src/security/vault-secret-resolver.ts";

export async function exerciseDevMmPollJourney(source: DataSource, env: NodeJS.ProcessEnv) {
  const ref = { id: "test", version: 1, contentHash: `sha256:${"a".repeat(64)}` as const };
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
  let now = Date.now();
  let entries = [
    {
      id: "a".repeat(26),
      user_id: devMmPollOperatorUserId,
      channel_id: devMattermostChannelId,
      type: "",
      message: "old",
      delete_at: 0,
    },
  ];
  let attempts: { path: string; body: unknown }[] = [];
  let timeoutAt = -1;
  let rateLimited = false;
  let postRateLimited = false;
  const get = async (path: string) => {
    if (rateLimited) return new Response(null, { status: 429, headers: { "retry-after": "30" } });
    if (path === "/api/v4/users/me") return Response.json({ id: devMattermostBotUserId });
    return Response.json({
      order: entries.map((post) => post.id),
      posts: Object.fromEntries(entries.map((post) => [post.id, post])),
    });
  };
  const post = async (path: string, body: unknown) => {
    attempts.push({ path, body });
    if (attempts.length === timeoutAt) throw new DOMException("hidden", "TimeoutError");
    if (postRateLimited)
      return new Response(null, { status: 429, headers: { "retry-after": "30" } });
    if (path === "/api/v4/channels/direct") {
      const author = (body as string[])[1]!;
      return Response.json({
        id: "z".repeat(26),
        type: "D",
        name: [devMattermostBotUserId, author].sort().join("__"),
      });
    }
    return new Response(null, { status: 201 });
  };
  const worker = () =>
    createDevMmPollLoop({
      source,
      env,
      authorization: new DevMmPollAuthorization(env, "worker", mapping),
      get,
      post,
      clock: () => now,
    });
  let workerA = worker();
  let workerB = worker();
  await Promise.all([workerA.run(), workerB.run()]);
  const add = (letter: string, author = devMmPollOperatorUserId) => {
    const item = {
      id: letter.repeat(26),
      user_id: author,
      channel_id: devMattermostChannelId,
      type: "",
      message: "@awp-bot мои запросы",
      delete_at: 0,
    };
    entries = [item, ...entries];
    return item;
  };
  const expireLease = async () => {
    await source.query(
      "UPDATE dev_mm_poll_cursors SET lease_until=clock_timestamp()-interval '1 second' WHERE lease_until IS NOT NULL",
    );
  };
  const run = async (advanceLease = true) => {
    now += 31_000;
    if (advanceLease) await expireLease();
    await Promise.all([workerA.run(), workerB.run()]);
  };
  const first = add("b");
  await run();
  expect(attempts).toHaveLength(3);
  expect(attempts[2]!.body).toEqual({
    channel_id: devMattermostChannelId,
    root_id: first.id,
    message: "ответил в личных сообщениях",
  });
  await run();
  expect(attempts).toHaveLength(3);

  const store = new DevMmPollStore(source, env);
  const owner = "00000000-0000-4000-8000-000000000001";
  const before = add("c", "c".repeat(26));
  await expireLease();
  let lease = (await store.acquire(owner))!;
  await store.accept(lease, first.id, before.id, [{ postId: before.id, authorId: before.user_id }]);
  await store.claim(lease);
  workerA = worker();
  workerB = worker();
  await run();
  expect(attempts).toHaveLength(6);
  expect((attempts[4]!.body as { message: string }).message).toBe(
    "Привязка вашего аккаунта не настроена. Обратитесь к администратору AWP.",
  );

  const after = add("d", "d".repeat(26));
  await expireLease();
  lease = (await store.acquire(owner))!;
  await store.accept(lease, before.id, after.id, [{ postId: after.id, authorId: after.user_id }]);
  await store.claim(lease);
  expect(await store.reserveDm(lease, after.id, false)).toBe(true);
  workerA = worker();
  workerB = worker();
  await run();
  expect(attempts).toHaveLength(6);
  const states = (await source.query("SELECT dm_state FROM dev_mm_poll_inbox WHERE post_id=$1", [
    after.id,
  ])) as { dm_state: string }[];
  expect(states[0]?.dm_state).toBe("UNKNOWN");

  for (const [letter, position] of [
    ["e", 1],
    ["f", 2],
    ["g", 3],
  ] as const) {
    attempts = [];
    timeoutAt = position;
    add(letter, letter.repeat(26));
    await run();
    expect(attempts).toHaveLength(position);
    await run();
    expect(attempts).toHaveLength(position);
  }
  timeoutAt = -1;
  attempts = [];
  postRateLimited = true;
  add("h", "h".repeat(26));
  await run();
  expect(attempts).toHaveLength(1);
  postRateLimited = false;
  await run(false);
  expect(attempts).toHaveLength(1);
  await expireLease();
  attempts = [];
  rateLimited = true;
  await run();
  expect(attempts).toHaveLength(0);
  rateLimited = false;
  await expireLease();
  entries = [];
  await run();
  const cursors = (await source.query("SELECT polling_state FROM dev_mm_poll_cursors")) as {
    polling_state: string;
  }[];
  expect(cursors[0]?.polling_state).toBe("STOPPED_ANCHOR_MISSING");
  await run();
  expect(attempts).toHaveLength(0);
}
