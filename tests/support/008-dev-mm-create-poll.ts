import { createServer, type IncomingMessage } from "node:http";

import { expect } from "vitest";

import { createDevMmAgentModel } from "../../packages/runtime-composition/src/hermes/dev-mm-agent-model.ts";
import { runDevMmAgentModelTurn } from "../../packages/runtime-composition/src/hermes/dev-mm-agent-protocol.ts";
import { devMattermostBotUserId, devMattermostChannelId } from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { createDevMmRemoteAgentModel } from "../../packages/runtime-composition/src/mattermost/dev-mm-agent-remote.ts";
import { openDevMmClarificationHttp } from "../../packages/runtime-composition/src/mattermost/dev-mm-clarification-http.ts";
import { createDevMmCreateDirectContext } from "../../packages/runtime-composition/src/mattermost/dev-mm-create-direct-context.ts";
import { isDevMmDirectChannelActive } from "../../packages/runtime-composition/src/mattermost/dev-mm-direct-authority.ts";
import { DevMmPollAuthorization } from "../../packages/runtime-composition/src/mattermost/dev-mm-poll-authorization.ts";
import { createDevMmPollLoop } from "../../packages/runtime-composition/src/mattermost/dev-mm-poll-loop.ts";
import type { VaultSecretMapping } from "../../packages/runtime-composition/src/security/vault-secret-resolver.ts";

type CreationInput = Parameters<typeof createDevMmCreateDirectContext>[0];
type NativeCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type NativeRequest = {
  tools: { function: { name: string } }[];
  messages: { role: string; content?: string; tool_calls?: NativeCall[] }[];
};

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

export async function startDevMmCreatePollJourney(input: {
  creation: Omit<CreationInput, "model" | "fetchPage" | "renew">;
  mapping: VaultSecretMapping;
  createCalls: () => Promise<number>;
}) {
  const { creation } = input;
  const { source, authorId, principalId, channelId, deployment } = creation;
  const env = { ...creation.env, AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true", AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" };
  const postDocument = (id: string, userId: string, message: string) => ({
    id, user_id: userId, channel_id: channelId, message, root_id: "", type: "", edit_at: 0, delete_at: 0,
  });
  const posts = [postDocument("z".repeat(26), devMattermostBotUserId, "Локальный тестовый диалог")];
  const delivered: ReturnType<typeof postDocument>[] = [];
  const toolNames: string[] = [];
  const modelRequests: NativeRequest[] = [];
  const failures: unknown[] = [];
  const native = (name: string, args: unknown): NativeCall => ({ id: name, type: "function",
    function: { name, arguments: JSON.stringify(args) } });
  let origin = "";
  const nativeModel = createDevMmAgentModel({ endpoint: "http://fixture.invalid/model", model: "local-native-fixture",
    token: "local-only", fetch: async (_url, init) => await fetch(`${origin}/model`, init) });
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader("content-type", "application/json");
      const reply = (value: unknown) => { response.end(JSON.stringify(value)); };
      if (request.method === "GET" && request.url === "/api/v4/users/me") {
        reply({ id: devMattermostBotUserId });
      } else if (request.method === "GET" && request.url?.startsWith("/api/v4/channels/")) {
        const url = new URL(request.url, "http://fixture.invalid");
        expect(url.searchParams.get("per_page")).toBe("50");
        expect(url.pathname).toMatch(new RegExp(`^/api/v4/channels/(${channelId}|${devMattermostChannelId})/posts$`, "u"));
        const pagePosts = url.pathname.includes(channelId) && url.searchParams.get("page") === "0" ? posts : [];
        reply({ order: pagePosts.map((post) => post.id), posts: Object.fromEntries(pagePosts.map((post) => [post.id, post])) });
      } else if (request.method === "POST" && request.url === "/api/v4/channels/direct") {
        expect(await readJson(request)).toEqual([devMattermostBotUserId, authorId]);
        reply({ id: channelId, type: "D", name: [devMattermostBotUserId, authorId].sort().join("__") });
      } else if (request.method === "POST" && request.url === "/api/v4/posts") {
        const body = await readJson(request);
        expect(body.channel_id).toBe(channelId);
        expect(typeof body.message).toBe("string");
        const post = postDocument(String(delivered.length + 1).padStart(26, "t"), devMattermostBotUserId, String(body.message));
        delivered.push(post);
        posts.unshift(post);
        reply(post);
      } else if (request.method === "POST" && request.url === "/hermes") {
        const body = await readJson(request);
        expect(body.mode).toBe("AGENT");
        reply(await runDevMmAgentModelTurn(body.messages, nativeModel, 2000, body.skills));
      } else if (request.method === "POST" && request.url === "/model") {
        const body = await readJson(request) as unknown as NativeRequest;
        modelRequests.push(body);
        const offered = body.tools.map((tool) => tool.function.name);
        const previous = body.messages.flatMap((message) => message.tool_calls ?? []).map((call) => call.function.name);
        const status = body.messages.filter((message) => message.role === "user").at(-1)?.content === "Покажи статус последнего создания";
        const calls = offered.includes("confirm_task_creation_intent")
          ? [native("confirm_task_creation_intent", {})]
          : status ? (previous.includes("get_my_latest_task_creation_status") ? [] : [native("get_my_latest_task_creation_status", {})])
          : !previous.includes("get_task_creation_options")
            ? [native("get_task_creation_options", {}), native("find_awp_task_assignees", { query: "mm-test-assignee" })]
            : !previous.includes("prepare_task_creation")
              ? [native("prepare_task_creation", { summary: "Mattermost integration task",
                description: "Created only in the local Jira fixture after explicit confirmation", assigneeQuery: "mm-test-assignee" })]
              : [];
        toolNames.push(...calls.map((call) => call.function.name));
        reply({ choices: [{ finish_reason: calls.length ? "tool_calls" : "stop", message: calls.length
          ? { content: null, tool_calls: calls } : { content: "Задача создана: RNDB2C-999999." } }] });
      } else throw new Error("UNEXPECTED_LOCAL_MM_ROUTE");
    })().catch((error: unknown) => {
      failures.push(error);
      response.statusCode = 500;
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("LOCAL_MM_ADDRESS_INVALID");
  origin = `http://127.0.0.1:${address.port}`;
  const close = async () => await new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error) reject(error); else resolve(); });
  });
  try {
    const model = createDevMmRemoteAgentModel({ request: async (payload, signal) => {
      const response = await fetch(`${origin}/hermes`, { method: "POST", signal,
        headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      expect(response.status).toBe(200);
      return await response.json() as unknown;
    } });
    await source.query(`INSERT INTO dev_mm_direct_channels(workspace_id,project_id,channel_id,author_mm_user_id,
      principal_id,anchor_post_id) VALUES($1,$2,$3,$4,$5,$6)`,
    [deployment.workspaceId, deployment.projectIds[0], channelId, authorId, principalId, "z".repeat(26)]);
    const authorization = new DevMmPollAuthorization(env, "worker", input.mapping);
    const get = async (path: string) => await fetch(`${origin}${path}`);
    const post = async (path: string, body: unknown) => await fetch(`${origin}${path}`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const open = async (target: { authorId: string; principalId: string; channelId: string }) =>
      await openDevMmClarificationHttp({ ...target, authorization, get, post,
        assertActive: async () => await source.transaction((manager) => isDevMmDirectChannelActive(manager, env, target)) });
    let now = Date.now();
    const options: Parameters<typeof createDevMmPollLoop>[0] = {
      source, env, authorization, clock: () => now,
      get, post,
      agentModel: model, agentSearch: async () => { throw new Error("UNEXPECTED_JIRA_SEARCH"); },
      createContext: (context) => createDevMmCreateDirectContext({ ...creation, ...context, env, model }),
      deliverCreateResults: true, openDirect: open, toolPlan: true,
      classify: async () => { throw new Error("UNEXPECTED_CLASSIFIER"); },
      planDirect: async () => { throw new Error("UNEXPECTED_LEGACY_PLAN"); },
      readAssigneeIdentity: async () => { throw new Error("UNEXPECTED_LEGACY_IDENTITY"); },
    };
    const poll = createDevMmPollLoop(options);
    const advance = async () => {
      now += 16_000;
      await source.query(`UPDATE dev_mm_poll_cursors SET lease_until=clock_timestamp()-interval '1 second'
        WHERE workspace_id=$1 AND project_id=$2`, [deployment.workspaceId, deployment.projectIds[0]]);
      await source.query(`UPDATE dev_mm_direct_channels SET checked_at=NULL
        WHERE workspace_id=$1 AND project_id=$2`, [deployment.workspaceId, deployment.projectIds[0]]);
      await source.query(`UPDATE dev_mm_direct_inbox SET delivery_attempted_at=delivery_attempted_at-interval '16 seconds'
        WHERE workspace_id=$1 AND project_id=$2`, [deployment.workspaceId, deployment.projectIds[0]]);
    };
    posts.unshift(postDocument("c".repeat(26), authorId,
      "Создай задачу Mattermost integration task, описание Created only in the local Jira fixture after explicit confirmation, исполнитель mm-test-assignee"));
    await poll.run();
    expect(failures).toEqual([]);
    expect(await input.createCalls()).toBe(0);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.message).toContain("Mattermost integration task");
    expect(delivered[0]!.message).toContain("Mattermost Test Assignee");
    expect(delivered[0]!.message).not.toContain("RNDB2C-999999");
    const drafts = await source.query(`SELECT id,state,preview_post_id FROM dev_mm_create_drafts
      WHERE workspace_id=$1 AND project_id=$2 AND source_post_id=$3`,
    [deployment.workspaceId, deployment.projectIds[0], "c".repeat(26)]) as { id: string; state: string; preview_post_id: string }[];
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ state: "PRESENTED", preview_post_id: delivered[0]!.id });
    posts.unshift(postDocument("e".repeat(26), authorId, "Подтверждаю создание этой задачи"));
    await advance();
    await poll.run();
    expect(failures).toEqual([]);
    expect(await input.createCalls()).toBe(0);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]!.message).toContain("поставлено в очередь");
    expect(toolNames).toEqual(["get_task_creation_options", "find_awp_task_assignees", "prepare_task_creation",
      "confirm_task_creation_intent"]);
    return {
      draftId: drafts[0]!.id, model, open,
      verifyResult: async (issueKey: string) => {
        await advance();
        const other = createDevMmPollLoop(options);
        await Promise.all([poll.run(), other.run()]);
        expect(failures).toEqual([]);
        expect(delivered.map((post) => post.message).filter((text) => text === `Задача создана: ${issueKey}.`)).toHaveLength(1);
        await advance();
        await createDevMmPollLoop(options).run();
        expect(delivered).toHaveLength(3);
        expect(await source.query(`SELECT 1 FROM dev_mm_agent_evidence WHERE workspace_id=$1 AND channel_id=$2`,
          [deployment.workspaceId, channelId])).toEqual([]);
        posts.unshift(postDocument("f".repeat(26), authorId, "Покажи статус последнего создания"));
        await advance();
        await poll.run();
        expect(failures).toEqual([]);
        expect(delivered).toHaveLength(4);
        expect(delivered[3]!.message).toBe(`Задача создана: ${issueKey}.`);
        const statusRequests = modelRequests.filter((request) => request.messages.some((message) =>
          message.role === "user" && message.content === "Покажи статус последнего создания"));
        expect(statusRequests.length).toBeGreaterThan(0);
        for (const request of statusRequests) {
          const assistantTexts = request.messages.filter((message) => message.role === "assistant").map((message) => message.content);
          expect(assistantTexts).not.toContain(delivered[0]!.message);
          expect(assistantTexts).not.toContain(delivered[2]!.message);
        }
        expect(toolNames).toContain("get_my_latest_task_creation_status");
        expect(await input.createCalls()).toBe(1);
      },
      close: async () => { authorization.close(); await close(); },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
