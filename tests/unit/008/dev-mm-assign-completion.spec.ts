import { expect, it, vi } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import {
  completeDevMmAssignInTransaction,
  failDevMmAssignInTransaction,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-completion.ts";

const payload = {
  issueKey: "RNDB2C-12",
  summary: "Example",
  previousAssignee: null,
  nextPrincipalId: "33333333-3333-4333-8333-333333333333",
  nextAssignee: "new",
};
const command = {
  status: "DISPATCHED",
  commandType: "mattermost.task.assign",
  recoveryPolicy: "NONE_AMBIGUOUS",
  source: { mattermostAssignDraftId: "draft" },
  actor: { kind: "HUMAN", principalId: "principal" },
  workspaceId: "workspace",
  projectId: "project",
  payload,
  payloadHash: sha256(payload),
};

it("applies only the exact dispatched draft after matching readback", async () => {
  const query = vi.fn().mockResolvedValue([[{ id: "draft" }], 1]);
  const manager = { query, queryRunner: { isTransactionActive: true } };
  await completeDevMmAssignInTransaction({
    manager: manager as never,
    command: command as never,
    observedAssignee: "new",
  });
  expect(query).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("previous_assignee IS NOT DISTINCT FROM $7"),
    [
      "draft",
      "workspace",
      "project",
      "principal",
      "RNDB2C-12",
      "Example",
      null,
      payload.nextPrincipalId,
      "new",
      "APPLIED",
      "DISPATCHING",
    ],
  );
  await expect(
    completeDevMmAssignInTransaction({
      manager: manager as never,
      command: command as never,
      observedAssignee: "old",
    }),
  ).rejects.toThrow("COMPLETION_INVALID");
  await expect(
    completeDevMmAssignInTransaction({
      manager: manager as never,
      command: { ...command, payloadHash: "wrong" } as never,
      observedAssignee: "new",
    }),
  ).rejects.toThrow("COMPLETION_INVALID");
  expect(query).toHaveBeenCalledTimes(1);
});

it("marks only unsent or expired dispatched commands and refuses stale drafts", async () => {
  const query = vi.fn().mockResolvedValue([[{ id: "draft" }], 1]);
  const manager = { query, queryRunner: { isTransactionActive: true } };
  const now = new Date("2026-12-29T12:00:00Z");
  const queued = { ...command, status: "QUEUED" };
  await failDevMmAssignInTransaction({
    manager: manager as never,
    command: queued as never,
    state: "NOT_SENT",
    now,
  });
  expect((query.mock.calls[0]![1] as unknown[]).slice(-2)).toEqual(["NOT_SENT", "CONFIRMED"]);
  const dispatched = {
    ...command,
    effectInvocationStartedAt: new Date(now.getTime() - 1000),
    executionLeaseExpiresAt: new Date(now.getTime() - 1),
  };
  await failDevMmAssignInTransaction({
    manager: manager as never,
    command: dispatched as never,
    state: "AMBIGUOUS",
    now,
  });
  expect((query.mock.calls[1]![1] as unknown[]).slice(-2)).toEqual(["AMBIGUOUS", "DISPATCHING"]);
  await expect(
    failDevMmAssignInTransaction({
      manager: manager as never,
      command: { ...dispatched, executionLeaseExpiresAt: new Date(now.getTime() + 1) } as never,
      state: "AMBIGUOUS",
      now,
    }),
  ).rejects.toThrow("FAILURE_INVALID");
  await expect(
    failDevMmAssignInTransaction({
      manager: manager as never,
      command: dispatched as never,
      state: "NOT_SENT",
      now,
    }),
  ).rejects.toThrow("FAILURE_INVALID");
  query.mockResolvedValueOnce([[], 0]);
  await expect(
    completeDevMmAssignInTransaction({
      manager: manager as never,
      command: command as never,
      observedAssignee: "new",
    }),
  ).rejects.toThrow("COMPLETION_CONFLICT");
});
