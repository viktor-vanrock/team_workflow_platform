import { expect, it, vi } from "vitest";

import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { readDevMmClarificationReply } from "../../../packages/runtime-composition/src/mattermost/dev-mm-clarification-reply.ts";

const channelId = "a".repeat(26);
const authorId = "b".repeat(26);
const promptPostId = "c".repeat(26);
const replyId = "d".repeat(26);
const post = (id: string, userId: string, message: string, extra: object = {}) => ({
  id,
  user_id: userId,
  channel_id: channelId,
  message,
  type: "",
  root_id: "",
  delete_at: 0,
  ...extra,
});
const prompt = post(promptPostId, devMattermostBotUserId, "Выберите вариант");
const reply = post(replyId, authorId, "2", { root_id: promptPostId });
const page = (posts: ReturnType<typeof post>[]) => ({
  order: posts.map(({ id }) => id),
  posts: Object.fromEntries(posts.map((item) => [item.id, item])),
});
const run = async (posts: ReturnType<typeof post>[]) =>
  await readDevMmClarificationReply({
    channelId,
    authorId,
    promptPostId,
    candidateCount: 2,
    fetchPage: async () => page(posts),
  });

it("accepts one numeric reply from the author in the prompt thread", async () => {
  expect(await run([reply, prompt])).toEqual({
    state: "CHOICE",
    postId: replyId,
    candidateIndex: 1,
  });
  expect(await run([prompt, reply])).toEqual({ state: "WAIT" });
  expect(await run([post(replyId, authorId, "2"), prompt])).toEqual({ state: "WAIT" });
  expect(
    await run([post(replyId, "e".repeat(26), "2", { root_id: promptPostId }), prompt]),
  ).toEqual({ state: "WAIT" });
});

it("accepts only the latest choice and rejects missing or altered prompts", async () => {
  expect(await run([{ ...reply, message: "3" }, prompt])).toEqual({ state: "INVALID" });
  expect(await run([{ ...reply, message: "2 или 1" }, prompt])).toEqual({ state: "INVALID" });
  expect(await run([reply, { ...reply, id: "f".repeat(26), message: "1" }, prompt])).toEqual({
    state: "CHOICE",
    postId: replyId,
    candidateIndex: 1,
  });
  expect(await run([reply])).toEqual({ state: "PROMPT_MISSING" });
  expect(await run([reply, { ...prompt, user_id: authorId }])).toEqual({ state: "PROMPT_MISSING" });
  expect(await run([reply, { ...prompt, delete_at: 1 }])).toEqual({ state: "PROMPT_MISSING" });
});

it("accepts an unambiguous written ordinal without guessing on negation or multiple choices", async () => {
  expect(await run([{ ...reply, message: "у первого Иванова" }, prompt])).toEqual({ state: "CHOICE", postId: replyId, candidateIndex: 0 });
  expect(await run([{ ...reply, message: "второго, пожалуйста" }, prompt])).toEqual({ state: "CHOICE", postId: replyId, candidateIndex: 1 });
  expect(await run([{ ...reply, message: "не первого" }, prompt])).toEqual({ state: "INVALID" });
  expect(await run([{ ...reply, message: "первого или второго" }, prompt])).toEqual({ state: "INVALID" });
});

it("rejects a foreign channel and duplicate ids and caps page reads", async () => {
  await expect(run([{ ...reply, channel_id: "e".repeat(26) }, prompt])).rejects.toThrow(
    "DEV_MM_CLARIFICATION_PAGE_INVALID",
  );
  await expect(run([reply, reply, prompt])).rejects.toThrow("DEV_MM_CLARIFICATION_PAGE_INVALID");
  const fetchPage = vi.fn(async (number: number) =>
    page(
      Array.from({ length: 50 }, (_, index) =>
        post((number * 50 + index).toString(36).padStart(26, "0"), authorId, "не ответ"),
      ),
    ),
  );
  expect(
    await readDevMmClarificationReply({
      channelId,
      authorId,
      promptPostId,
      candidateCount: 2,
      fetchPage,
    }),
  ).toEqual({ state: "PROMPT_MISSING" });
  expect(fetchPage).toHaveBeenCalledTimes(10);
});
