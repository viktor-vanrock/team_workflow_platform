import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";
import { DevMmPollStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({ currentDevMmPollReadAuthority: vi.fn() }));

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
};

describe("dev MM polling store guard", () => {
  it("loads evidence only for the bound principal and matching answer digest", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const channel = { channelId: "a".repeat(26), authorId: "b".repeat(26), principalId, anchorPostId: "c".repeat(26) };
    const lease = { owner: principalId, fence: "2", initialized: true, anchorPostId: null };
    const query = vi.fn().mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([{ reads: [] }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "ALLOWED", principalId } as never);
    expect(await store.readAgentEvidence(lease, channel, "d".repeat(26), "private answer")).toEqual([]);
    expect(query.mock.calls[1]![0]).toContain("o.author_mm_user_id=$5 AND o.principal_id=$6 AND e.answer_digest=$7");
    expect(query.mock.calls[1]![1]).toContain(createHash("sha256").update("private answer").digest("hex"));
    expect(query.mock.calls[1]![1]).not.toContain("private answer");
    query.mockReset().mockResolvedValue([{ ok: 1 }]);
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" } as never);
    expect(await store.readAgentEvidence(lease, channel, "d".repeat(26), "private answer")).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });
  it("opens only the active private channel bound to the current principal", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const authorId = "b".repeat(26);
    const channelId = "a".repeat(26);
    const anchorPostId = "c".repeat(26);
    const lease = { owner: principalId, fence: "2", initialized: true, anchorPostId: null };
    const query = vi.fn().mockResolvedValue([{ ok: 1 }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" } as never);
    expect(await store.directChannelForAuthor(lease, authorId, principalId)).toBeNull();
    query.mockClear().mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([{ channel_id: channelId, anchor_post_id: anchorPostId }]);
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "ALLOWED", principalId } as never);
    expect(await store.directChannelForAuthor(lease, authorId, principalId)).toEqual({ authorId, principalId, channelId, anchorPostId });
    expect(query.mock.calls[1]![0]).toContain("polling_state='ACTIVE'");
    expect(query.mock.calls[1]![1]).toContain(principalId);
  });
  it("fences direct cursor updates and refuses to read or accept for a changed principal", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const channel = { channelId: "a".repeat(26), authorId: "b".repeat(26), principalId, anchorPostId: "c".repeat(26) };
    const lease = { owner: principalId, fence: "2", initialized: true, anchorPostId: null };
    const query = vi.fn().mockResolvedValue([{ ok: 1 }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" } as never);
    expect(await store.acceptDirectPage(lease, channel, "d".repeat(26), [])).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
    query.mockClear();
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "ALLOWED", principalId } as never);
    expect(await store.acceptDirectPage(lease, channel, "d".repeat(26), ["e".repeat(26), "f".repeat(26)])).toBe(true);
    expect(query.mock.calls[1]![0]).toContain("anchor_post_id=$6");
    expect(query.mock.calls[2]![1]).toContain("e".repeat(26));
    expect(query.mock.calls[3]![1]).toContain("f".repeat(26));
    await expect(store.acceptDirectPage(lease, channel, "d".repeat(26), ["e".repeat(26), "e".repeat(26)]))
      .rejects.toThrow("DEV_MM_DIRECT_INPUT_INVALID");
    query.mockReset().mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([]);
    await expect(store.acceptDirectPage(lease, channel, "d".repeat(26), ["e".repeat(26)]))
      .rejects.toThrow("DEV_MM_DIRECT_CURSOR_CONFLICT");
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("recovers unsent direct work but never repeats an ambiguous in-flight delivery", async () => {
    const query = vi.fn().mockResolvedValue([{ ok: 1 }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    await store.recoverDirectInbox({ owner: "owner", fence: "3", initialized: true, anchorPostId: null });
    expect(query.mock.calls[1]![0]).toContain("delivery_state='UNKNOWN'");
    expect(query.mock.calls[1]![0]).toContain("delivery_state='IN_FLIGHT'");
    expect(query.mock.calls[2]![0]).toContain("processing_state='PENDING'");
    expect(query.mock.calls[2]![0]).toContain("delivery_state='NOT_STARTED'");
  });

  it("retains unfinished private messages and recent origins during cleanup", async () => {
    const query = vi.fn().mockResolvedValue([{ ok: 1 }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    await store.cleanupDirect({ owner: "owner", fence: "3", initialized: true, anchorPostId: null });
    expect(query.mock.calls[1]![0]).toContain("processing_state='FINISHED'");
    expect(query.mock.calls[2]![0]).toContain("interval '7 days'");
    expect(query.mock.calls[3]![0]).toContain("NOT EXISTS (SELECT 1 FROM dev_mm_direct_inbox");
    expect(query.mock.calls[3]![0]).toContain("NOT EXISTS (SELECT 1 FROM dev_mm_direct_origins");
  });

  it("defers direct replies while clarification is active and excludes the consumed choice", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const item = { channelId: "a".repeat(26), authorId: "b".repeat(26), principalId,
      anchorPostId: "c".repeat(26), postId: "d".repeat(26) };
    const lease = { owner: principalId, fence: "3", initialized: true, anchorPostId: null };
    const query = vi.fn().mockResolvedValue([{ state: "PENDING", reply_post_id: null }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    expect(await store.directClarificationState(lease, item, "e".repeat(26))).toBe("WAIT");
    query.mockResolvedValue([{ state: "RESOLVED", reply_post_id: item.postId }]);
    expect(await store.directClarificationState(lease, item, "e".repeat(26))).toBe("CONSUMED");
    query.mockResolvedValue([{ ok: 1 }]);
    await store.deferDirect(lease, item);
    expect(query.mock.calls.at(-1)![0]).toContain("delivery_state='NOT_STARTED'");
    expect(query.mock.calls.at(-1)![0]).toContain("interval '15 seconds'");
  });

  it("uses only delivered private origins from the same bound author and principal", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const channel = { channelId: "a".repeat(26), authorId: "b".repeat(26), principalId, anchorPostId: "c".repeat(26) };
    const lease = { owner: principalId, fence: "3", initialized: true, anchorPostId: null };
    const query = vi.fn().mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([{ source_post_id: "d".repeat(26), source_kind: "PUBLIC" }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "ALLOWED", principalId } as never);
    expect(await store.resolveDirectOrigin(lease, channel, "e".repeat(26))).toEqual({ sourcePostId: "d".repeat(26), sourceKind: "PUBLIC" });
    expect(query.mock.calls[1]![0]).toContain("i.result_code='DELIVERED'");
    expect(query.mock.calls[1]![0]).toContain("o.principal_id=$5");
    query.mockClear();
    query.mockResolvedValue([{ ok: 1 }]);
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" } as never);
    expect(await store.resolveDirectOrigin(lease, channel, "e".repeat(26))).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("requires the current principal and delivered source to register a direct origin", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const channel = { channelId: "a".repeat(26), authorId: "b".repeat(26), principalId,
      anchorPostId: "c".repeat(26), botPostId: "c".repeat(26), sourcePostId: "d".repeat(26) };
    const lease = { owner: principalId, fence: "3", initialized: true, anchorPostId: null };
    const query = vi.fn().mockResolvedValue([{ ok: 1 }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "ALLOWED", principalId } as never);
    expect(await store.registerDirectDelivery(lease, channel)).toBe(true);
    expect(query.mock.calls[1]![0]).toContain("dm_state IN ('IN_FLIGHT','SENT')");
    expect(query.mock.calls[3]![0]).toContain("principal_id=$5");
    expect(query.mock.calls[5]![1]).toContain(channel.botPostId);
    query.mockClear();
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" } as never);
    expect(await store.registerDirectDelivery(lease, channel)).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
  });
  it("rejects every missing dev flag before accessing the database", () => {
    for (const key of Object.keys(env))
      expect(() => new DevMmPollStore({} as never, { ...env, [key]: undefined })).toThrow(
        "DEV_MM_POLL_STORE_DENIED",
      );
  });

  it("rejects malformed ownership and inputs before accessing the database", async () => {
    const store = new DevMmPollStore({} as never, env);
    await expect(store.acquire("bad-owner")).rejects.toThrow("DEV_MM_POLL_STORE_DENIED");
    await expect(store.initialize({} as never, "bad-post")).rejects.toThrow(
      "DEV_MM_POLL_INPUT_INVALID",
    );
    await expect(store.reserveDm({} as never, "bad-post", true)).rejects.toThrow(
      "DEV_MM_POLL_INPUT_INVALID",
    );
  });

  it("keeps a 15-second limit for bound users and 10 minutes for unbound users", async () => {
    const query = vi.fn().mockResolvedValue([{ ok: 1 }]);
    const source = {
      transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) =>
        await callback({ query }),
    };
    const store = new DevMmPollStore(source as never, env);
    const lease = { owner: "owner", fence: "1", initialized: true, anchorPostId: null };
    const postId = "a".repeat(26);
    await store.reserveDm(lease, postId, true);
    expect(query.mock.calls.at(-1)![1]).toEqual(expect.arrayContaining([15]));
    await store.reserveDm(lease, postId, false);
    expect(query.mock.calls.at(-1)![1]).toEqual(expect.arrayContaining([600]));
    await store.reservePublic(lease, postId);
    expect(query.mock.calls.at(-1)![1]).toEqual(expect.arrayContaining([15]));
  });

  it("requires a delivered private response from the same author when using a thread root", async () => {
    const query = vi.fn().mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([{ ok: 1 }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    const lease = { owner: "owner", fence: "1", initialized: true, anchorPostId: null };
    const root = "a".repeat(26);
    const author = "b".repeat(26);
    expect(await store.hasDeliveredThreadRoot(lease, root, author)).toBe(true);
    expect(query.mock.calls[1]![0]).toContain("result_code='DELIVERED'");
    expect(query.mock.calls[1]![0]).toContain("dm_state='SENT'");
    expect(query.mock.calls[1]![0]).toContain("NOT EXISTS (SELECT 1 FROM dev_mm_clarifications");
    expect(query.mock.calls[1]![1]).toEqual(expect.arrayContaining([root, author]));
    await expect(store.hasDeliveredThreadRoot(lease, "bad", author)).rejects.toThrow("DEV_MM_POLL_INPUT_INVALID");
  });

  it("records a selected Jira identity only after successful private delivery", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const candidate = { workspace_id: id, project_id: id, author_mm_user_id: "a".repeat(26), principal_id: id, source_post_id: "b".repeat(26), selected_binding_id: id, connection_id: id, login: "private-login" };
    const query = vi.fn(async (sql: string) => sql.includes("jsonb_array_elements") ? [candidate] : [{ ok: 1 }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    const lease = { owner: id, fence: "1", initialized: true, anchorPostId: null };
    await store.finishClarificationResponse(lease, id, "SENT");
    const saved = query.mock.calls.find(([sql]) => sql.includes("INSERT INTO dev_mm_dialogue_choices"));
    expect(saved).toBeDefined();
    expect(JSON.stringify(saved)).not.toContain("private-login");
    expect(JSON.stringify(saved)).toContain("sha256:");
    query.mockClear();
    await store.finishClarificationResponse(lease, id, "UNKNOWN");
    expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO dev_mm_dialogue_choices"))).toBe(false);
  });

  it("does not restore a choice when the user's AWP authority changes", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const query = vi.fn().mockResolvedValue([{ ok: 1 }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" } as never);
    expect(await store.threadChoice({ owner: id, fence: "1", initialized: true, anchorPostId: null }, "a".repeat(26), "b".repeat(26), id)).toEqual({ state: "UNAVAILABLE" });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("restores only the delivered choice associated with this author and principal", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const digest = `sha256:${"a".repeat(64)}`;
    const query = vi.fn().mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([{ clarification_id: id, binding_id: id, connection_id: id, login_digest: digest }]);
    const source = { transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) => await callback({ query }) };
    const store = new DevMmPollStore(source as never, env);
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "ALLOWED", principalId: id } as never);
    const author = "b".repeat(26);
    const post = "a".repeat(26);
    expect(await store.threadChoice({ owner: id, fence: "1", initialized: true, anchorPostId: null }, post, author, id)).toEqual({ state: "SELECTED", choice: { bindingId: id, connectionId: id, loginDigest: digest } });
    expect(query.mock.calls[1]![0]).toContain("c.response_state='SENT'");
    expect(query.mock.calls[1]![1]).toEqual(expect.arrayContaining([author, post, id]));
  });
});
