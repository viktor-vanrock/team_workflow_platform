import { expect, it, vi } from "vitest";

import {
  consumeDevMmClarification,
  createDevMmClarification,
  isDevMmClarificationActive,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-clarifications.ts";
import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";

vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({ currentDevMmPollReadAuthority: vi.fn() }),
);

const principal = "00000000-0000-4000-8000-000000000001";
const first = "00000000-0000-4000-8000-000000000002";
const second = "00000000-0000-4000-8000-000000000003";
const clarificationId = "00000000-0000-4000-8000-000000000004";
const authorId = "a".repeat(26);
const input = {
  authorId,
  postId: "b".repeat(26),
  principalId: principal,
  kind: "ASSIGNED_COUNT" as const,
  candidateBindingIds: [first, second],
};

it("creates a scoped, short-lived clarification only for verified candidates", async () => {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: principal });
  const manager = {
    queryRunner: { isTransactionActive: true },
    query: vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: first }, { id: second }])
      .mockResolvedValueOnce([
        { binding_id: first, classification_key: "INTERNAL" },
        { binding_id: second, classification_key: "INTERNAL" },
      ])
      .mockResolvedValue([]),
  };
  expect(await createDevMmClarification(manager as never, {}, input)).toMatch(/^[a-f0-9-]{36}$/u);
  expect(manager.query.mock.calls[0]![0]).toContain("pg_advisory_xact_lock");
  expect(manager.query.mock.calls[1]![0]).toContain(
    "w.classification_key IN ('PUBLIC','INTERNAL')",
  );
  expect(manager.query.mock.calls[1]![0]).toContain("FOR SHARE OF e");
  expect(manager.query.mock.calls[4]![0]).toContain("interval '10 minutes'");
  expect(manager.query.mock.calls[4]![0]).toContain(
    "statement_timestamp(),statement_timestamp()+interval '10 minutes'",
  );
  expect(manager.query.mock.calls[4]![1]).toContainEqual([first, second]);
  expect(currentDevMmPollReadAuthority).toHaveBeenLastCalledWith(manager, {}, authorId, [
    "INTERNAL",
    "INTERNAL",
  ]);
});

it("authorizes a DM read only for the current principal and exact active prompt", async () => {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: principal });
  const manager = {
    queryRunner: { isTransactionActive: true },
    query: vi.fn().mockResolvedValue([{ id: clarificationId }]),
  };
  const active = {
    authorId,
    principalId: principal,
    clarificationId,
    channelId: "c".repeat(26),
    promptPostId: "d".repeat(26),
  };
  expect(await isDevMmClarificationActive(manager as never, {}, active)).toBe(true);
  expect(manager.query.mock.calls[0]![0]).toContain("expires_at>clock_timestamp()");
  expect(manager.query.mock.calls[0]![1]).toEqual(
    expect.arrayContaining([active.channelId, active.promptPostId]),
  );
  vi.mocked(currentDevMmPollReadAuthority).mockResolvedValueOnce({ state: "DENIED" });
  expect(await isDevMmClarificationActive(manager as never, {}, active)).toBe(false);
  expect(manager.query).toHaveBeenCalledOnce();
  manager.query.mockResolvedValueOnce([]);
  expect(await isDevMmClarificationActive(manager as never, {}, active)).toBe(false);
});

it("rejects duplicate candidates, unverified identities and denied requesters", async () => {
  const manager = {
    queryRunner: { isTransactionActive: true },
    query: vi.fn().mockResolvedValue([{ id: first }]),
  };
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: principal });
  await expect(
    createDevMmClarification(
      manager as never,
      {},
      { ...input, candidateBindingIds: [first, first] },
    ),
  ).rejects.toThrow("DEV_MM_CLARIFICATION_INPUT_INVALID");
  expect(await createDevMmClarification(manager as never, {}, input)).toBeNull();
  expect(manager.query).toHaveBeenCalledTimes(2);
  vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" });
  manager.query.mockClear();
  expect(await createDevMmClarification(manager as never, {}, input)).toBeNull();
  expect(manager.query).toHaveBeenCalledTimes(1);
});

it("consumes only a still-verified option bound to the same user and unexpired prompt", async () => {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: principal });
  const manager = {
    queryRunner: { isTransactionActive: true },
    query: vi
      .fn()
      .mockResolvedValueOnce([{ id: first }])
      .mockResolvedValueOnce([{ binding_id: first, classification_key: "INTERNAL" }])
      .mockResolvedValueOnce([
        [
          {
            request_kind: "ASSIGNED_COUNT",
            external_principal_id: "ivan",
            connection_header_id: "jira",
          },
        ],
        1,
      ]),
  };
  expect(
    await consumeDevMmClarification(
      manager as never,
      {},
      {
        authorId,
        principalId: principal,
        clarificationId,
        bindingId: first,
        channelId: "c".repeat(26),
        promptPostId: "d".repeat(26),
        replyPostId: "e".repeat(26),
      },
    ),
  ).toEqual({ kind: "ASSIGNED_COUNT", login: "ivan", connectionId: "jira" });
  expect(manager.query.mock.calls[0]![0]).toContain("FOR SHARE");
  expect(manager.query.mock.calls[2]![0]).toContain("c.expires_at>clock_timestamp()");
  expect(manager.query.mock.calls[2]![0]).toContain("c.prompt_post_id=$8");
  expect(manager.query.mock.calls[2]![0]).toContain("state='PROCESSING'");
  expect(manager.query.mock.calls[2]![0]).toContain("e.id=ANY(c.candidate_binding_ids)");
  expect(manager.query.mock.calls[2]![0]).toContain(
    "p.authority_snapshot->'assignee'->>'externalPrincipalId'=e.external_principal_id",
  );
  expect(manager.query.mock.calls[2]![1]).toContain(authorId);
});

it("does not consume an option after access to its task classification is revoked", async () => {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValueOnce({ state: "ALLOWED", principalId: principal })
    .mockResolvedValueOnce({ state: "DENIED" });
  const manager = {
    queryRunner: { isTransactionActive: true },
    query: vi
      .fn()
      .mockResolvedValueOnce([{ id: first }])
      .mockResolvedValueOnce([{ binding_id: first, classification_key: "INTERNAL" }]),
  };
  expect(
    await consumeDevMmClarification(
      manager as never,
      {},
      {
        authorId,
        principalId: principal,
        clarificationId,
        bindingId: first,
        channelId: "c".repeat(26),
        promptPostId: "d".repeat(26),
        replyPostId: "e".repeat(26),
      },
    ),
  ).toBeNull();
  expect(manager.query).toHaveBeenCalledTimes(2);
});
