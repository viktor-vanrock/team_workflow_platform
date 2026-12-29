import { beforeEach, expect, it, vi } from "vitest";

import { createDevMmPollLoop } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-loop.ts";

const mocks = vi.hoisted(() => ({
  issue: vi.fn(),
  deliver: vi.fn(),
  answer: vi.fn(),
  store: {
    acquire: vi.fn(), renew: vi.fn(), cleanup: vi.fn(), claim: vi.fn(),
    pause: vi.fn(), finish: vi.fn(),
  },
}));

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-binding-challenges.ts", () => ({
  issueDevMmBindingChallenge: mocks.issue,
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-delivery.ts", () => ({
  deliverDevMmPoll: mocks.deliver,
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts")>(),
  answerDevMmPollRequest: mocks.answer,
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts", () => ({
  DevMmPollStore: class {
    acquire = mocks.store.acquire;
    renew = mocks.store.renew;
    cleanup = mocks.store.cleanup;
    claim = mocks.store.claim;
    pause = mocks.store.pause;
    finish = mocks.store.finish;
  },
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-http.ts", () => ({
  DevMmPollHttp: class { async verifyBot() {} },
  DevMmPollHttpError: class extends Error {},
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-page.ts", () => ({
  readDevMmPollPage: async () => "ACCEPTED",
  readDevMmPollInput: async () => "@awp-bot мои запросы",
  readDevMmPollDeliveryRoot: async () => "root",
}));

const author = "a".repeat(26);
const origin = "https://workflow-platform.dev.sberdevices.ru";
const source = {
  transaction: async (callback: (manager: unknown) => unknown) => callback({}),
} as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.store.acquire.mockResolvedValue({ owner: "owner", fence: "1" });
  mocks.store.claim.mockResolvedValue({ postId: "b".repeat(26), authorId: author, dmState: "NOT_STARTED" });
  mocks.answer.mockResolvedValue({ state: "UNBOUND" });
  mocks.issue.mockResolvedValue({ token: "t".repeat(43), code: "12345678" });
  mocks.deliver.mockResolvedValue({ code: "DELIVERED", httpStatus: 201, retryAfterMs: 0 });
});

function loop(env: Record<string, string>, bindingOrigin?: string) {
  return createDevMmPollLoop({
    source, env, authorization: {} as never, get: vi.fn(), post: vi.fn(),
    ...(bindingOrigin ? { bindingOrigin } : {}),
  });
}

it("keeps the old unbound answer when self-binding is disabled", async () => {
  await loop({}, origin).run();
  expect(mocks.issue).not.toHaveBeenCalled();
  expect(mocks.deliver.mock.calls[0]![0]).toMatchObject({
    text: "Привязка вашего аккаунта не настроена. Обратитесь к администратору AWP.",
    bound: false,
  });
});

it("creates the challenge lazily for the post author and only for a DM", async () => {
  const env = { AWP_DEV_HERMES_MM_BINDING_ENABLED: "true" };
  await loop(env, origin).run();
  expect(mocks.issue).not.toHaveBeenCalled();
  const delivery = mocks.deliver.mock.calls[0]![0] as { bound: boolean; text: () => Promise<string> };
  expect(delivery.bound).toBe(false);
  expect(await delivery.text()).toContain(`${origin}/dev/mm-binding#token=${"t".repeat(43)}`);
  expect(mocks.issue).toHaveBeenCalledWith(source, env, author);
});

it("rejects a substituted link origin", () => {
  expect(() => loop({ AWP_DEV_HERMES_MM_BINDING_ENABLED: "true" }, "https://example.org")).toThrow(
    "DEV_MM_BINDING_ORIGIN_DENIED",
  );
});
