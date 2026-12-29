import { expect, it, vi } from "vitest";

import { createDevMmPollLoop } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-loop.ts";

const mocks = vi.hoisted(() => ({
  poll: vi.fn(), process: vi.fn(), claimDirect: vi.fn(), recover: vi.fn(), cleanup: vi.fn(),
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-poll.ts", () => ({ pollDevMmDirectChannel: mocks.poll }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-loop.ts", () => ({ processDevMmDirect: mocks.process }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts", () => ({
  DevMmPollStore: class {
    acquire = vi.fn().mockResolvedValue({ owner: "owner", fence: "1", initialized: true, anchorPostId: null });
    renew = vi.fn().mockResolvedValue(undefined);
    pause = vi.fn().mockResolvedValue(undefined);
    cleanup = vi.fn().mockResolvedValue(undefined);
    claim = vi.fn().mockResolvedValue(null);
    claimDirect = mocks.claimDirect;
    recoverDirectInbox = mocks.recover;
    cleanupDirect = mocks.cleanup;
  },
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-page.ts", () => ({
  readDevMmPollPage: vi.fn().mockResolvedValue("EMPTY"),
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-http.ts", () => ({
  DevMmPollHttp: class { verifyBot = vi.fn().mockResolvedValue(undefined); page = vi.fn(); },
  DevMmPollHttpError: class extends Error {},
}));

it("runs the bounded private pipeline only with the enabled dev classifier and required capabilities", async () => {
  mocks.poll.mockReset().mockResolvedValue("ACCEPTED");
  mocks.process.mockReset().mockResolvedValue(0);
  mocks.claimDirect.mockReset().mockResolvedValue({ postId: "post" });
  mocks.recover.mockReset().mockResolvedValue(undefined);
  mocks.cleanup.mockReset().mockResolvedValue(undefined);
  const base = { source: {} as never, authorization: {} as never, get: vi.fn(), post: vi.fn(), toolPlan: true,
    classify: vi.fn(), planDirect: vi.fn(), readAssigneeIdentity: vi.fn(), openDirect: vi.fn() };
  await createDevMmPollLoop({ ...base, env: { AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true" } }).run();
  expect(mocks.recover).toHaveBeenCalledOnce();
  expect(mocks.poll).toHaveBeenCalledOnce();
  expect(mocks.process).toHaveBeenCalledWith(expect.objectContaining({ item: { postId: "post" } }));
  mocks.poll.mockClear();
  mocks.process.mockClear();
  mocks.recover.mockClear();
  await createDevMmPollLoop({ ...base, env: { AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "false" } }).run();
  expect(mocks.recover).not.toHaveBeenCalled();
  expect(mocks.poll).not.toHaveBeenCalled();
  expect(mocks.process).not.toHaveBeenCalled();
});
