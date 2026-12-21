import { describe, expect, it, vi } from "vitest";

import {
  devMattermostBotUserId,
  devMattermostChannelId,
} from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import {
  readDevMmPollInput,
  readDevMmPollPage,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-page.ts";

const anchor = "a".repeat(26);
const author = "b".repeat(26);
const post = (id: string, message: string, extra: object = {}) => ({
  id,
  user_id: author,
  channel_id: devMattermostChannelId,
  type: "",
  message,
  delete_at: 0,
  ...extra,
});
const page = (posts: ReturnType<typeof post>[]) => ({
  order: posts.map((entry) => entry.id),
  posts: Object.fromEntries(posts.map((entry) => [entry.id, entry])),
});
const lease = { owner: "owner", fence: "1", initialized: true, anchorPostId: anchor };
const store = () => ({ initialize: vi.fn(), accept: vi.fn(), stopMissingAnchor: vi.fn() });

describe("dev MM channel polling page", () => {
  it("rereads only the claimed live mention and rejects altered or missing input", async () => {
    const input = {
      postId: anchor,
      authorId: author,
      fetchPage: async () => page([post(anchor, "@awp-bot мои запросы")]),
    };
    expect(await readDevMmPollInput(input)).toBe("@awp-bot мои запросы");
    for (const changed of [
      post(anchor, "@awp-bot текст", { user_id: "c".repeat(26) }),
      post(anchor, "@awp-bot текст", { delete_at: 1 }),
      post(anchor, "@awp-bot текст", { type: "system_join_channel" }),
      post(anchor, "обычный текст"),
    ])
      expect(await readDevMmPollInput({ ...input, fetchPage: async () => page([changed]) })).toBe(
        null,
      );
    expect(await readDevMmPollInput({ ...input, fetchPage: async () => page([]) })).toBe(null);
    await expect(readDevMmPollInput({ ...input, postId: "invalid" })).rejects.toThrow(
      "DEV_MM_POLL_INPUT_INVALID",
    );
    await expect(
      readDevMmPollInput({
        ...input,
        fetchPage: async () => {
          throw new Error("RATE_LIMIT");
        },
      }),
    ).rejects.toThrow("RATE_LIMIT");
  });

  it("limits input rereads to ten pages and fails closed on a foreign channel", async () => {
    const fullPage = page(
      Array.from({ length: 50 }, (_, index) =>
        post(index.toString(36).padStart(26, "0"), "@awp-bot текст"),
      ),
    );
    const fetchPage = vi.fn(async () => fullPage);
    expect(await readDevMmPollInput({ postId: anchor, authorId: author, fetchPage })).toBe(null);
    expect(fetchPage).toHaveBeenCalledTimes(10);
    await expect(
      readDevMmPollInput({
        postId: anchor,
        authorId: author,
        fetchPage: async () => page([post(anchor, "@awp-bot", { channel_id: "c".repeat(26) })]),
      }),
    ).rejects.toThrow("DEV_MM_POLL_RESPONSE_INVALID");
  });
  it("starts at the present and ignores historical posts", async () => {
    const storage = store();
    expect(
      await readDevMmPollPage({
        lease: { ...lease, initialized: false, anchorPostId: null },
        store: storage,
        fetchPage: async () => page([post(anchor, "@awp-bot old")]),
      }),
    ).toBe("INITIALIZED");
    expect(storage.initialize).toHaveBeenCalledWith(expect.anything(), anchor);
    expect(storage.accept).not.toHaveBeenCalled();
  });
  it("accepts explicit mentions only, without persisting message text", async () => {
    const storage = store();
    const valid = "c".repeat(26);
    const fetchPage = vi.fn(async () =>
      page([
        post(valid, "@awp-bot мои запросы"),
        post("d".repeat(26), "hello"),
        post("e".repeat(26), "@awp-bot", { user_id: devMattermostBotUserId }),
        post("f".repeat(26), "@awp-bot", { type: "system_join_channel", user_id: "" }),
        post("g".repeat(26), "@awp-bot-other"),
        post(anchor, "old"),
      ]),
    );
    expect(await readDevMmPollPage({ lease, store: storage, fetchPage })).toBe("ACCEPTED");
    expect(fetchPage).toHaveBeenCalledWith(0, 50);
    expect(storage.accept).toHaveBeenCalledWith(lease, anchor, valid, [
      { postId: valid, authorId: author },
    ]);
  });
  it("stops on a missing anchor, but does not advance on HTTP failure", async () => {
    const storage = store();
    expect(
      await readDevMmPollPage({
        lease,
        store: storage,
        fetchPage: async () => page([post("c".repeat(26), "@awp-bot")]),
      }),
    ).toBe("ANCHOR_MISSING");
    expect(storage.stopMissingAnchor).toHaveBeenCalledOnce();
    const unavailable = store();
    await expect(
      readDevMmPollPage({
        lease,
        store: unavailable,
        fetchPage: async () => {
          throw new Error("RATE_LIMIT");
        },
      }),
    ).rejects.toThrow("RATE_LIMIT");
    expect(unavailable.accept).not.toHaveBeenCalled();
    expect(unavailable.stopMissingAnchor).not.toHaveBeenCalled();
  });

  it("never advances beyond the page budget when the anchor is not found", async () => {
    const storage = store();
    const fullPage = page(
      Array.from({ length: 50 }, (_, index) =>
        post(index.toString(36).padStart(26, "0"), "@awp-bot"),
      ),
    );
    const fetchPage = vi.fn(async () => fullPage);
    expect(await readDevMmPollPage({ lease, store: storage, fetchPage })).toBe("ANCHOR_MISSING");
    expect(fetchPage).toHaveBeenCalledTimes(10);
    expect(storage.accept).not.toHaveBeenCalled();
    expect(storage.stopMissingAnchor).toHaveBeenCalledOnce();
  });
});
