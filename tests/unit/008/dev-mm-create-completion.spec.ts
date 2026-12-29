import { expect, it, vi } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import { completeDevMmCreateInTransaction, failDevMmCreateInTransaction } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-completion.ts";

const payload = { projectKey: "TEST", fields: { summary: "title" } };
const command = { status: "DISPATCHED", commandType: "mattermost.task.create",
  source: { mattermostCreateDraftId: "draft" }, actor: { kind: "HUMAN", principalId: "principal" },
  workspaceId: "workspace", projectId: "project", payload, payloadHash: sha256(payload) };

it("records the verified issue in the caller's transaction for the exact dispatched draft", async () => {
  const query = vi.fn().mockResolvedValue([[{ id: "draft" }], 1]);
  const manager = { query, queryRunner: { isTransactionActive: true } };
  await completeDevMmCreateInTransaction({ manager: manager as never, command: command as never, issueKey: "TEST-42" });
  expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("state='DISPATCHING'"),
    ["draft", "workspace", "project", "principal", JSON.stringify(payload), "TEST-42"]);
});

it("records unsent and expired ambiguous commands only against their exact drafts", async () => {
  const query = vi.fn().mockResolvedValue([[{ id: "draft" }], 1]);
  const manager = { query, queryRunner: { isTransactionActive: true } };
  const now = new Date("2026-12-26T12:00:00Z");
  const queued = { ...command, status: "QUEUED", recoveryPolicy: "NONE_AMBIGUOUS" };
  await failDevMmCreateInTransaction({ manager: manager as never, command: queued as never, state: "NOT_SENT", now });
  expect(query).toHaveBeenLastCalledWith(expect.stringContaining("state=$7"),
    ["draft", "workspace", "project", "principal", JSON.stringify(payload), "NOT_SENT", "CONFIRMED"]);
  const dispatched = { ...queued, status: "DISPATCHED", effectInvocationStartedAt: new Date(now.getTime() - 1000),
    executionLeaseExpiresAt: new Date(now.getTime() - 1) };
  await failDevMmCreateInTransaction({ manager: manager as never, command: dispatched as never, state: "AMBIGUOUS", now });
  expect(query).toHaveBeenLastCalledWith(expect.any(String),
    ["draft", "workspace", "project", "principal", JSON.stringify(payload), "AMBIGUOUS", "DISPATCHING"]);
  await expect(failDevMmCreateInTransaction({ manager: manager as never, command: { ...dispatched,
    executionLeaseExpiresAt: new Date(now.getTime() + 1) } as never, state: "AMBIGUOUS", now })).rejects.toThrow("FAILURE_INVALID");
  await expect(failDevMmCreateInTransaction({ manager: manager as never, command: dispatched as never,
    state: "NOT_SENT", now })).rejects.toThrow("FAILURE_INVALID");
  await expect(failDevMmCreateInTransaction({ manager: manager as never, command: { ...queued, payloadHash: "wrong" } as never,
    state: "NOT_SENT", now })).rejects.toThrow("FAILURE_INVALID");
  expect(query).toHaveBeenCalledTimes(2);
});

it("refuses stale draft state, mismatched commands and issue keys", async () => {
  const query = vi.fn().mockResolvedValue([[], 0]);
  const manager = { query, queryRunner: { isTransactionActive: true } };
  const input = { manager: manager as never, command: command as never, issueKey: "TEST-42" };
  await expect(completeDevMmCreateInTransaction(input)).rejects.toThrow("COMPLETION_CONFLICT");
  await expect(completeDevMmCreateInTransaction({ ...input, issueKey: "OTHER-42" })).rejects.toThrow("COMPLETION_INVALID");
  await expect(completeDevMmCreateInTransaction({ ...input, command: { ...command, status: "QUEUED" } as never }))
    .rejects.toThrow("COMPLETION_INVALID");
  await expect(completeDevMmCreateInTransaction({ ...input, command: { ...command, payloadHash: "changed" } as never }))
    .rejects.toThrow("COMPLETION_INVALID");
  expect(query).toHaveBeenCalledTimes(1);
});
