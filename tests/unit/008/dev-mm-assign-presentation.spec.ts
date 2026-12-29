import { expect, it, vi } from "vitest";

import { prepareDevMmAssignPresentation } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-presentation.ts";

function fixture() {
  return {
    snapshot: {
      issueKey: "RNDB2C-1",
      summary: "Task",
      previousAssignee: "old",
      nextAssignee: "new",
      nextPrincipalId: "11111111-1111-4111-8111-111111111111",
    },
    channelId: "channel",
    sourcePostId: "source",
    expiresAt: new Date(),
    revalidate: vi.fn().mockResolvedValue(true),
    store: {
      prepare: vi.fn().mockResolvedValue({ id: "draft" }),
      preview: vi.fn().mockResolvedValue("preview"),
      presented: vi.fn().mockResolvedValue(true),
    },
  };
}

it("checks the exact draft before presentation and records the delivered post", async () => {
  const input = fixture();
  const result = await prepareDevMmAssignPresentation(input);
  expect(input.revalidate).toHaveBeenCalledTimes(2);
  expect(await result.beforeSend()).toBe(true);
  await expect(
    result.onDeliveredPost({ channelId: "channel", postId: "post", text: "preview" }),
  ).resolves.toBeUndefined();
  expect(input.store.presented).toHaveBeenCalledWith({
    id: "draft",
    postId: "post",
    preview: "preview",
  });
  await expect(
    result.onDeliveredPost({ channelId: "other", postId: "post", text: "preview" }),
  ).rejects.toThrow();
});

it("never presents stale or unavailable drafts", async () => {
  const stale = fixture();
  stale.revalidate.mockResolvedValue(false);
  await expect(prepareDevMmAssignPresentation(stale)).rejects.toThrow("DEV_MM_ASSIGN_DRAFT_STALE");
  expect(stale.store.prepare).not.toHaveBeenCalled();
  const missing = fixture();
  missing.store.preview.mockResolvedValue(null);
  await expect(prepareDevMmAssignPresentation(missing)).rejects.toThrow(
    "DEV_MM_ASSIGN_PREVIEW_UNAVAILABLE",
  );
});
