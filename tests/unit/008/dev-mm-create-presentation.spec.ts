import { expect, it, vi } from "vitest";

import { prepareDevMmCreatePresentation } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-presentation.ts";

function fixture() {
  const store = { prepare: vi.fn().mockResolvedValue({ id: "draft" }), preview: vi.fn().mockResolvedValue("server preview"),
    presented: vi.fn().mockResolvedValue(true) };
  const input = { draft: { summary: "original" }, channelId: "channel", sourcePostId: "source",
    expiresAt: new Date("2027-01-01"), store, revalidate: vi.fn().mockResolvedValue(true) };
  return { input, store };
}

it("renders the saved draft and records only the exact delivered preview", async () => {
  const { input, store } = fixture();
  const presentation = await prepareDevMmCreatePresentation(input);
  input.draft.summary = "changed";
  expect(presentation.text).toBe("server preview");
  expect(await presentation.beforeSend()).toBe(true);
  expect(input.revalidate).toHaveBeenLastCalledWith({ summary: "original" });
  await expect(presentation.onDeliveredPost({ channelId: "direct", postId: "post", text: "wrong" }))
    .rejects.toThrow("PREVIEW_NOT_RECORDED");
  expect(store.presented).not.toHaveBeenCalled();
  await expect(presentation.onDeliveredPost({ channelId: "direct", postId: "post", text: "server preview" }))
    .rejects.toThrow("PREVIEW_NOT_RECORDED");
  expect(store.presented).not.toHaveBeenCalled();
  await presentation.onDeliveredPost({ channelId: "channel", postId: "post", text: "server preview" });
  expect(store.presented).toHaveBeenCalledExactlyOnceWith({ draftId: "draft", channelId: "channel", postId: "post",
    preview: "server preview" });
});

it("fails closed on stale data, an unavailable preview or failure to record", async () => {
  const stale = fixture();
  stale.input.revalidate.mockResolvedValueOnce(false);
  await expect(prepareDevMmCreatePresentation(stale.input)).rejects.toThrow("DRAFT_STALE");
  expect(stale.store.prepare).not.toHaveBeenCalled();
  const unavailable = fixture();
  unavailable.store.preview.mockResolvedValue(null);
  await expect(prepareDevMmCreatePresentation(unavailable.input)).rejects.toThrow("PREVIEW_UNAVAILABLE");
  const failed = fixture();
  const presentation = await prepareDevMmCreatePresentation(failed.input);
  failed.store.presented.mockResolvedValue(false);
  await expect(presentation.onDeliveredPost({ channelId: "channel", postId: "post", text: "server preview" }))
    .rejects.toThrow("PREVIEW_NOT_RECORDED");
});
