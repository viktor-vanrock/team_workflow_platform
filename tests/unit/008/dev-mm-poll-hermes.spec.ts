import { beforeEach, describe, expect, it, vi } from "vitest";

import { createDevMmPollLoop } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-loop.ts";
import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";

const fixtures = vi.hoisted(() => ({
  message: "@awp-bot покажи мои обращения",
  finish: vi.fn(),
  deliver: vi.fn(),
  publicDeliver: vi.fn(),
  pause: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts", () => ({
  DevMmPollStore: class {
    acquire = vi.fn().mockResolvedValue({ owner: "owner", fence: "1" });
    renew = vi.fn().mockResolvedValue(undefined);
    cleanup = vi.fn().mockResolvedValue(undefined);
    claim = vi
      .fn()
      .mockResolvedValue({ postId: "post", authorId: "author", dmState: "NOT_STARTED" });
    finish = fixtures.finish;
    pause = fixtures.pause;
  },
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-http.ts", () => ({
  DevMmPollHttp: class {
    verifyBot = vi.fn().mockResolvedValue(undefined);
    page = vi.fn();
  },
  DevMmPollHttpError: class extends Error {},
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-page.ts", () => ({
  readDevMmPollInput: async () => fixtures.message,
  readDevMmPollPage: async () => "ACCEPTED",
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-delivery.ts", () => ({
  deliverDevMmPoll: fixtures.deliver,
  deliverDevMmPublic: fixtures.publicDeliver,
}));
vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({
    currentDevMmPollReadAuthority: vi.fn(),
  }),
);

const enabled = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
};
const allowed = { state: "ALLOWED" as const, principalId: "principal" };

describe("worker Hermes intent handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixtures.message = "@awp-bot покажи мои обращения";
    fixtures.deliver.mockResolvedValue({ code: "DELIVERED", httpStatus: 201, retryAfterMs: 0 });
    fixtures.publicDeliver.mockResolvedValue({
      code: "DELIVERED",
      httpStatus: 201,
      retryAfterMs: 0,
    });
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue(allowed);
  });

  function setup(
    classify: (message: string) => Promise<unknown>,
    env: Readonly<Record<string, string | undefined>> = enabled,
    chat?: (message: string) => Promise<unknown>,
    clock?: () => number,
  ) {
    let transactionActive = false;
    const manager = { query: vi.fn().mockResolvedValue([]) };
    const source = {
      transaction: async (callback: (entityManager: typeof manager) => Promise<unknown>) => {
        transactionActive = true;
        try {
          return await callback(manager);
        } finally {
          transactionActive = false;
        }
      },
    };
    const worker = createDevMmPollLoop({
      source: source as never,
      env,
      authorization: {} as never,
      get: vi.fn(),
      post: vi.fn(),
      ...(clock ? { clock } : {}),
      classify: async (message) => {
        expect(transactionActive).toBe(false);
        return await classify(message);
      },
      ...(chat
        ? {
            chat: async (message: string) => {
              expect(transactionActive).toBe(false);
              return await chat(message);
            },
          }
        : {}),
    });
    return { worker, manager };
  }

  it("polls at most every five seconds and pauses the lease accordingly", async () => {
    let now = 1_000;
    const classify = vi.fn().mockResolvedValue("UNKNOWN");
    const { worker } = setup(classify, enabled, undefined, () => now);
    await worker.run();
    expect(fixtures.pause).toHaveBeenLastCalledWith(expect.anything(), 5_000);
    now += 4_999;
    await worker.run();
    expect(classify).toHaveBeenCalledTimes(1);
    now += 1;
    await worker.run();
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it("honours a longer Mattermost 429 pause", async () => {
    fixtures.deliver.mockResolvedValue({
      code: "RATE_LIMITED",
      httpStatus: 429,
      retryAfterMs: 60_000,
    });
    const { worker } = setup(vi.fn().mockResolvedValue("UNKNOWN"));
    await worker.run();
    expect(fixtures.pause).toHaveBeenCalledWith(expect.anything(), 60_000);
  });

  it("answers explicitly general messages only after checking and rechecking authority", async () => {
    fixtures.message = "@awp-bot сколько сантиметров в метре?";
    const chat = vi.fn().mockResolvedValue({ answer: "100 сантиметров" });
    await setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    ).worker.run();
    expect(chat).toHaveBeenCalledOnce();
    expect(fixtures.publicDeliver.mock.calls[0]![0].text).toBe(
      "Ответ Hermes без доступа к Jira и данным задач:\n100 сантиметров",
    );
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(currentDevMmPollReadAuthority).toHaveBeenCalledTimes(2);
  });

  it("does not deliver chat when access is revoked during the model call", async () => {
    vi.mocked(currentDevMmPollReadAuthority)
      .mockResolvedValueOnce(allowed)
      .mockResolvedValue({ state: "DENIED" });
    const chat = vi.fn().mockResolvedValue({ answer: "ответ" });
    await setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    ).worker.run();
    expect(chat).toHaveBeenCalledOnce();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("does not deliver chat when the user binding changes during the model call", async () => {
    vi.mocked(currentDevMmPollReadAuthority)
      .mockResolvedValueOnce(allowed)
      .mockResolvedValue({ state: "ALLOWED", principalId: "different" });
    const chat = vi.fn().mockResolvedValue({ answer: "ответ" });
    await setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    ).worker.run();
    expect(chat).toHaveBeenCalledOnce();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
    expect(fixtures.finish).toHaveBeenCalledWith(expect.anything(), "post", "DENIED");
  });

  it("keeps a task-related question private even if classified as general", async () => {
    fixtures.message = "@awp-bot что со статусом RNDB2C-2386?";
    await setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      vi.fn().mockResolvedValue({ answer: "не знаю" }),
    ).worker.run();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
    expect(fixtures.deliver).toHaveBeenCalledOnce();
  });

  it("does not call chat without its independent flag", async () => {
    const chat = vi.fn();
    await setup(vi.fn().mockResolvedValue("GENERAL"), enabled, chat).worker.run();
    expect(chat).not.toHaveBeenCalled();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Доступно:");
  });

  it.each(["UNKNOWN", "MINE", { intent: "GENERAL" }])(
    "does not chat for classification %s",
    async (classification) => {
      const chat = vi.fn();
      await setup(
        vi.fn().mockResolvedValue(classification),
        { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
        chat,
      ).worker.run();
      expect(chat).not.toHaveBeenCalled();
    },
  );

  it("uses command help if chat fails", async () => {
    const chat = vi.fn().mockRejectedValue(new Error("secret"));
    await setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    ).worker.run();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Доступно:");
  });

  it("classifies after authorization and rechecks rights before reading data", async () => {
    const classify = vi.fn().mockResolvedValue("MINE");
    const { worker, manager } = setup(classify);
    await worker.run();
    expect(classify).toHaveBeenCalledOnce();
    expect(currentDevMmPollReadAuthority).toHaveBeenCalledTimes(3);
    expect(manager.query).toHaveBeenCalledOnce();
    expect(fixtures.deliver.mock.calls[0]![0].text).toBe("Запросы не найдены.");
  });

  it("executes a selected task search privately", async () => {
    fixtures.message = "@awp-bot покажи список задач которые в работе или новые";
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue({
        intent: "SEARCH_TASKS",
        scope: "PROJECT",
        statuses: ["NEW", "IN_PROGRESS"],
      }),
    );
    await worker.run();
    expect(manager.query).toHaveBeenCalledOnce();
    expect(manager.query.mock.calls[0]![0]).toContain("ANY($3::text[])");
    expect(fixtures.deliver).toHaveBeenCalledOnce();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it.each([
    "AWP_ENVIRONMENT",
    "AWP_SUPERADMIN_ENVIRONMENT",
    "AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED",
  ])("does not send text when %s is missing", async (flag) => {
    const classify = vi.fn();
    const { worker } = setup(classify, { ...enabled, [flag]: "" });
    await worker.run();
    expect(classify).not.toHaveBeenCalled();
  });

  it("does not send existing commands to the model", async () => {
    fixtures.message = "@awp-bot мои запросы";
    const classify = vi.fn();
    await setup(classify).worker.run();
    expect(classify).not.toHaveBeenCalled();
  });

  it.each(["UNBOUND", "DENIED"] as const)("does not classify if access is %s", async (state) => {
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state });
    const classify = vi.fn();
    await setup(classify).worker.run();
    expect(classify).not.toHaveBeenCalled();
  });

  it.each([new Error("offline"), new DOMException("timeout", "TimeoutError")])(
    "falls back if Hermes fails",
    async (error) => {
      const { worker, manager } = setup(vi.fn().mockRejectedValue(error));
      await worker.run();
      expect(manager.query).not.toHaveBeenCalled();
      expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Доступно:");
    },
  );

  it("falls back on invalid model output", async () => {
    const { worker, manager } = setup(vi.fn().mockResolvedValue({ intent: "MINE", extra: true }));
    await worker.run();
    expect(manager.query).not.toHaveBeenCalled();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Доступно:");
  });

  it("does not read or deliver when rights are revoked during classification", async () => {
    vi.mocked(currentDevMmPollReadAuthority)
      .mockResolvedValueOnce(allowed)
      .mockResolvedValue({ state: "DENIED" });
    const { worker, manager } = setup(vi.fn().mockResolvedValue("MINE"));
    await worker.run();
    expect(manager.query).not.toHaveBeenCalled();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.finish).toHaveBeenCalledWith(expect.anything(), "post", "DENIED");
  });

  it("does not read or deliver when the binding changes during classification", async () => {
    vi.mocked(currentDevMmPollReadAuthority)
      .mockResolvedValueOnce(allowed)
      .mockResolvedValue({ state: "ALLOWED", principalId: "different" });
    const { worker, manager } = setup(vi.fn().mockResolvedValue("MINE"));
    await worker.run();
    expect(manager.query).not.toHaveBeenCalled();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.finish).toHaveBeenCalledWith(expect.anything(), "post", "DENIED");
  });

  it("does not log the message or error contents when classification fails", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      fixtures.message = "@awp-bot secret-message-marker";
      await setup(vi.fn().mockRejectedValue(new Error("secret-error-marker"))).worker.run();
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret-message-marker");
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret-error-marker");
      expect(log).toHaveBeenCalledWith("DEV_MM_HERMES stage=CLASSIFIER code=FAILED");
    } finally {
      log.mockRestore();
    }
  });

  it("logs safe classifier and chat outcomes without exposing failures", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      fixtures.message = "@awp-bot сколько сантиметров в метре?";
      await setup(
        vi.fn().mockResolvedValue("GENERAL"),
        { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
        vi.fn().mockRejectedValue(new Error("secret-chat-error")),
      ).worker.run();
      expect(log).toHaveBeenCalledWith("DEV_MM_HERMES stage=CLASSIFIER code=GENERAL");
      expect(log).toHaveBeenCalledWith("DEV_MM_HERMES stage=CHAT code=FAILED");
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret-chat-error");
      expect(JSON.stringify(log.mock.calls)).not.toContain(fixtures.message);
    } finally {
      log.mockRestore();
    }
  });
});
