import { expect, it, vi } from "vitest";

import { consumeDevMmLiveClarification, createDevMmLiveClarification, isDevMmLiveClarificationPromptAllowed, resolveDevMmLiveClarificationChoice } from "../../../packages/runtime-composition/src/mattermost/dev-mm-live-clarifications.ts";
import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({
  currentDevMmPollReadAuthority: vi.fn(),
}));

const principalId = "00000000-0000-4000-8000-000000000001";
const connectionId = "00000000-0000-4000-8000-000000000002";
const first = "00000000-0000-4000-8000-000000000003";
const second = "00000000-0000-4000-8000-000000000004";
const input = {
  authorId: "a".repeat(26),
  postId: "b".repeat(26),
  principalId,
  kind: "ASSIGNED_COUNT" as const,
  candidates: [
    { bindingId: first, connectionId, login: "ivan", displayName: "Иван Иванов" },
    { bindingId: second, connectionId, login: "ivan2", displayName: "Иван Петров" },
  ],
};

function setup() {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId });
  const manager = {
    queryRunner: { isTransactionActive: true },
    query: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: first, connection_id: connectionId, classification_key: "INTERNAL" },
      { id: second, connection_id: connectionId, classification_key: "INTERNAL" },
    ]).mockResolvedValue([]),
  };
  return manager;
}

it("stores only checked linked task options with a ten minute lifetime", async () => {
  const manager = setup();
  expect(await createDevMmLiveClarification(manager as never, {}, input)).toMatch(/^[a-f0-9-]{36}$/u);
  expect(manager.query.mock.calls[1]![0]).toContain("FOR SHARE OF b,w");
  expect(manager.query.mock.calls[3]![1]).toContain(JSON.stringify(input.candidates));
  expect(manager.query.mock.calls[3]![0]).toContain("interval '10 minutes'");
});

it("rejects invalid or changed candidates and revoked permissions", async () => {
  const invalid = setup();
  await expect(createDevMmLiveClarification(invalid as never, {}, {
    ...input, candidates: [input.candidates[0]!, input.candidates[0]!],
  })).rejects.toThrow("DEV_MM_CLARIFICATION_INPUT_INVALID");
  const changed = setup();
  changed.query.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([
    { id: first, connection_id: connectionId, classification_key: "INTERNAL" },
  ]);
  expect(await createDevMmLiveClarification(changed as never, {}, input)).toBeNull();
  const denied = setup();
  vi.mocked(currentDevMmPollReadAuthority)
    .mockResolvedValueOnce({ state: "ALLOWED", principalId })
    .mockResolvedValueOnce({ state: "DENIED" });
  expect(await createDevMmLiveClarification(denied as never, {}, input)).toBeNull();
  expect(denied.query).toHaveBeenCalledTimes(2);
});

it("resolves only a saved candidate bound to the exact unexpired private prompt", async () => {
  const manager = setup();
  manager.query.mockReset().mockResolvedValueOnce([{
    binding_id: first,
    connection_id: connectionId,
    external_entity_id: "123",
    classification_key: "INTERNAL",
    login: "ivan",
    display_name: "Иван Иванов",
  }]);
  const choice = {
    clarificationId: "00000000-0000-4000-8000-000000000005",
    principalId,
    authorId: input.authorId,
    channelId: "c".repeat(26),
    promptPostId: "d".repeat(26),
    bindingId: first,
  };
  expect(await resolveDevMmLiveClarificationChoice(manager as never, {}, choice)).toEqual({
    ...input.candidates[0], externalEntityId: "123",
  });
  expect(manager.query.mock.calls[0]![0]).toContain("c.candidate_binding_ids[choice.ordinality::integer]=b.id");
  expect(manager.query.mock.calls[0]![0]).toContain("c.expires_at>clock_timestamp()");
  vi.mocked(currentDevMmPollReadAuthority)
    .mockResolvedValueOnce({ state: "ALLOWED", principalId })
    .mockResolvedValueOnce({ state: "DENIED" });
  manager.query.mockResolvedValueOnce([{
    binding_id: first, connection_id: connectionId, external_entity_id: "123",
    classification_key: "INTERNAL", login: "ivan", display_name: "Иван Иванов",
  }]);
  expect(await resolveDevMmLiveClarificationChoice(manager as never, {}, choice)).toBeNull();
});

it("rechecks Jira outside transactions before consuming a choice exactly once", async () => {
  const manager = setup();
  const row = {
    binding_id: first, connection_id: connectionId, external_entity_id: "123",
    classification_key: "INTERNAL", login: "ivan", display_name: "Иван Иванов",
  };
  manager.query.mockReset().mockResolvedValueOnce([row]).mockResolvedValueOnce([])
    .mockResolvedValueOnce([row]).mockResolvedValueOnce([[{ request_kind: "ASSIGNED_COUNT" }], 1]);
  let inTransaction = false;
  const source = {
    transaction: async (fn: (value: typeof manager) => Promise<unknown>) => {
      inTransaction = true;
      try { return await fn(manager); } finally { inTransaction = false; }
    },
  };
  const readIdentity = vi.fn(async () => {
    expect(inTransaction).toBe(false);
    return { login: "ivan", displayName: "Иван Иванов" };
  });
  const choice = {
    source: source as never, env: {}, principalId, authorId: input.authorId,
    clarificationId: "00000000-0000-4000-8000-000000000005",
    channelId: "c".repeat(26), promptPostId: "d".repeat(26),
    replyPostId: "e".repeat(26), bindingId: first, readIdentity,
  };
  expect(await consumeDevMmLiveClarification(choice)).toEqual({
    kind: "ASSIGNED_COUNT", candidate: input.candidates[0],
  });
  expect(manager.query.mock.calls[3]![0]).toContain("state='PENDING'");
  expect(manager.query.mock.calls[3]![0]).toContain("RETURNING request_kind");
});

it("rechecks every prompt option in Jira and rejects changed or unauthorized choices", async () => {
  const manager = setup();
  const rows = input.candidates.map((candidate, index) => ({
    binding_id: candidate.bindingId, connection_id: connectionId, external_entity_id: String(index + 1),
    classification_key: "INTERNAL", login: candidate.login, display_name: candidate.displayName, candidate_count: 2,
  }));
  manager.query.mockReset().mockResolvedValue(rows);
  let inTransaction = false;
  const source = { transaction: async (fn: (value: typeof manager) => Promise<unknown>) => {
    inTransaction = true;
    try { return await fn(manager); } finally { inTransaction = false; }
  } };
  const readIdentity = vi.fn(async ({ externalEntityId }: { externalEntityId: string }) => {
    expect(inTransaction).toBe(false);
    const candidate = input.candidates[Number(externalEntityId) - 1]!;
    return { login: candidate.login, displayName: candidate.displayName };
  });
  const prompt = {
    source: source as never, env: {}, clarificationId: "00000000-0000-4000-8000-000000000005",
    principalId, authorId: input.authorId, postId: input.postId, readIdentity,
  };
  expect(await isDevMmLiveClarificationPromptAllowed(prompt)).toBe(true);
  expect(readIdentity).toHaveBeenCalledTimes(2);
  readIdentity.mockResolvedValueOnce({ login: "other", displayName: "Иван Иванов" });
  expect(await isDevMmLiveClarificationPromptAllowed(prompt)).toBe(false);
  vi.mocked(currentDevMmPollReadAuthority).mockResolvedValueOnce({ state: "DENIED" });
  expect(await isDevMmLiveClarificationPromptAllowed(prompt)).toBe(false);
});
