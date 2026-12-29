import { describe, expect, it, vi } from "vitest";

import {
  devMattermostBotUserId,
  devMattermostChannelId,
} from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import {
  isDevMmPollThreadRootAvailable,
  readDevMmPollDeliveryRoot,
  readDevMmPollInput,
  readDevMmPollPage,
  readDevMmPollThreadHistory,
  readDevMmPollThreadPublicDialogue,
  readDevMmPollThreadRoot,
  readDevMmPollVerifiedSource,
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
  it("accepts a different author's intact thread root without reading its contents into context", async () => {
    const root = { ...post(anchor, "discussion"), user_id: "c".repeat(26), root_id: "", edit_at: 0 };
    const check = async (entry: typeof root) => await isDevMmPollThreadRootAvailable({ rootId: anchor, fetchPage: async () => page([entry]) });
    expect(await check(root)).toBe(true);
    expect(await check({ ...root, edit_at: 1 })).toBe(false);
    expect(await check({ ...root, delete_at: 1 })).toBe(false);
    expect(await check({ ...root, root_id: "d".repeat(26) })).toBe(false);
  });
  it("finds the original thread root without trusting changed or foreign messages", async () => {
    const replyId = "r".repeat(26);
    const message = "@awp-bot какой номер?";
    const reply = { ...post(replyId, message), root_id: anchor };
    const read = async (entry: typeof reply) => await readDevMmPollDeliveryRoot({ postId: replyId, authorId: author, message, fetchPage: async () => page([entry]) });
    expect(await read(reply)).toBe(anchor);
    expect(await read({ ...reply, root_id: "" })).toBe(replyId);
    expect(await read({ ...reply, root_id: replyId })).toBeNull();
    expect(await read({ ...reply, user_id: "x".repeat(26) })).toBeNull();
    expect(await read({ ...reply, message: "изменено" })).toBeNull();
    expect(await read({ ...reply, delete_at: 1 })).toBeNull();
  });
  it("only restores an unedited public source belonging to the same author", async () => {
    const source = { ...post(anchor, "@awp-bot задачи Иванова"), root_id: "", edit_at: 0 };
    const read = async (entry: typeof source) => await readDevMmPollVerifiedSource({ postId: anchor, authorId: author, fetchPage: async () => page([entry]) });
    expect(await read(source)).toEqual({ postId: anchor, message: source.message, rootId: "" });
    expect(await read({ ...source, edit_at: 1 })).toBeNull();
    expect(await read({ ...source, user_id: "x".repeat(26) })).toBeNull();
    expect(await read({ ...source, root_id: anchor })).toBeNull();
    expect(await read({ ...source, delete_at: 1 })).toBeNull();
  });
  it("collects only earlier unedited messages from the same author and thread", async () => {
    const replyId = "r".repeat(26);
    const earlierId = "e".repeat(26);
    const thread = [
      post("z".repeat(26), "@awp-bot будущий ответ", { root_id: anchor, edit_at: 0 }),
      post(replyId, "@awp-bot статус?", { root_id: anchor, edit_at: 0 }),
      post(earlierId, "@awp-bot покажи QA-2", { root_id: anchor, edit_at: 0 }),
      post("f".repeat(26), "@awp-bot чужой", { root_id: anchor, edit_at: 0, user_id: "c".repeat(26) }),
      post("g".repeat(26), "@awp-bot изменён", { root_id: anchor, edit_at: 1 }),
      post(anchor, "@awp-bot задачи Иванова", { root_id: "", edit_at: 0 }),
    ];
    expect(await readDevMmPollThreadHistory({ postId: replyId, rootId: anchor, authorId: author, fetchPage: async () => page(thread) }))
      .toEqual([{ postId: earlierId, message: "@awp-bot покажи QA-2" }]);
  });
  it("collects public bot replies and same-author messages in chronological order", async () => {
    const replyId = "r".repeat(26);
    const botId = "d".repeat(26);
    const previousId = "e".repeat(26);
    const thread = [
      post(replyId, "@awp-bot 3+3", { root_id: anchor, edit_at: 0 }),
      post(botId, "4", { root_id: anchor, edit_at: 0, user_id: devMattermostBotUserId }),
      post(previousId, "@awp-bot 2+2", { root_id: anchor, edit_at: 0 }),
      post("f".repeat(26), "@awp-bot чужой", { root_id: anchor, edit_at: 0, user_id: "c".repeat(26) }),
      post(anchor, "@awp-bot 1+1", { root_id: "", edit_at: 0 }),
    ];
    expect(await readDevMmPollThreadPublicDialogue({ postId: replyId, rootId: anchor, authorId: author, fetchPage: async () => page(thread) })).toEqual([
      { postId: previousId, role: "USER", message: "@awp-bot 2+2" },
      { postId: botId, role: "BOT", message: "4" },
    ]);
  });
  it("reads only the same author's unedited root for a number follow-up", async () => {
    const replyId = "r".repeat(26);
    const message = "@awp-bot а какой номер задачи";
    const reply = post(replyId, message, { root_id: anchor });
    const root = post(anchor, "@awp-bot есть задачи на Иванов", { root_id: "", edit_at: 0 });
    const input = { postId: replyId, authorId: author, message, fetchPage: async () => page([reply, root]) };
    expect(await readDevMmPollThreadRoot(input)).toEqual({ postId: anchor, message: root.message });
    for (const changed of [
      { user_id: "c".repeat(26) }, { edit_at: 1 }, { delete_at: 1 },
      { root_id: "d".repeat(26) }, { message: "не вопрос боту" },
    ]) {
      expect(await readDevMmPollThreadRoot({ ...input, fetchPage: async () => page([reply, { ...root, ...changed }]) })).toBeNull();
    }
    expect(await readDevMmPollThreadRoot({ ...input, message: "@awp-bot другой вопрос" })).toBeNull();
    expect(await readDevMmPollThreadRoot({ ...input, fetchPage: async () => page([post(replyId, message, { root_id: "" }), root]) })).toBeNull();
  });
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
  it("accepts an unmentioned reply only when its author and root have an eligible session", async () => {
    const storage = store();
    const root = "r".repeat(26), own = "s".repeat(26), foreign = "t".repeat(26);
    const acceptThreadReply = vi.fn(async (item: { authorId: string; rootId: string }) => item.authorId === author && item.rootId === root);
    const fetchPage = async () => page([post(foreign, "да", { root_id: root, user_id: "z".repeat(26) }),
      post(own, "название", { root_id: root, edit_at: 0 }), post(anchor, "старое")]);
    expect(await readDevMmPollPage({ lease, store: storage, fetchPage, acceptThreadReply })).toBe("ACCEPTED");
    expect(storage.accept).toHaveBeenCalledWith(lease, anchor, foreign, [{ postId: own, authorId: author }]);
    expect(await readDevMmPollInput({ postId: own, authorId: author, fetchPage })).toBeNull();
    expect(await readDevMmPollInput({ postId: own, authorId: author, fetchPage, allowUnmentioned: true })).toBe("название");
    expect(await readDevMmPollVerifiedSource({ postId: own, authorId: author, fetchPage, allowUnmentioned: true }))
      .toEqual({ postId: own, message: "название", rootId: root });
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
