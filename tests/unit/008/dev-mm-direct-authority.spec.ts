import { expect, it, vi } from "vitest";

import { isDevMmDirectChannelActive, isDevMmDirectDeliveryActive } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-authority.ts";
import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({ currentDevMmPollReadAuthority: vi.fn() }));

it("requires a transaction, current principal and the exact active private channel", async () => {
  const principalId = "11111111-1111-4111-8111-111111111111";
  const input = { channelId: "a".repeat(26), authorId: "b".repeat(26), principalId };
  const query = vi.fn().mockResolvedValue([{ ok: 1 }]);
  const manager = { queryRunner: { isTransactionActive: true }, query };
  vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" } as never);
  expect(await isDevMmDirectChannelActive(manager as never, {}, input)).toBe(false);
  expect(query).not.toHaveBeenCalled();
  vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "ALLOWED", principalId } as never);
  expect(await isDevMmDirectChannelActive(manager as never, {}, input)).toBe(true);
  expect(query.mock.calls[0]![0]).toContain("polling_state='ACTIVE'");
  expect(query.mock.calls[0]![1]).toEqual(expect.arrayContaining([input.channelId, input.authorId, principalId]));
  query.mockResolvedValue([]);
  expect(await isDevMmDirectChannelActive(manager as never, {}, input)).toBe(false);
  await expect(isDevMmDirectChannelActive({ queryRunner: { isTransactionActive: false } } as never, {}, input))
    .rejects.toThrow("DEV_MM_DIRECT_TRANSACTION_REQUIRED");
});

it("requires the exact fenced in-flight message before direct delivery", async () => {
  const principalId = "11111111-1111-4111-8111-111111111111";
  const input = { channelId: "a".repeat(26), authorId: "b".repeat(26), principalId, postId: "c".repeat(26), fence: "4" };
  const query = vi.fn().mockResolvedValue([{ ok: 1 }]);
  const manager = { queryRunner: { isTransactionActive: true }, query };
  vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "ALLOWED", principalId } as never);
  expect(await isDevMmDirectDeliveryActive(manager as never, {}, input)).toBe(true);
  expect(query.mock.calls[1]![0]).toContain("delivery_state='IN_FLIGHT'");
  expect(query.mock.calls[1]![1]).toContain("4");
  await expect(isDevMmDirectDeliveryActive(manager as never, {}, { ...input, fence: "0" })).rejects.toThrow();
});
