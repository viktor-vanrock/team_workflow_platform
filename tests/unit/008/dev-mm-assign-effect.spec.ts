import { expect, it, vi } from "vitest";

import { executeDevMmAssignEffect } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-effect.ts";

function fixture() {
  const snapshot = {
    issueKey: "RNDB2C-12",
    summary: "Task",
    previousAssignee: "old",
    nextPrincipalId: "11111111-1111-4111-8111-111111111111",
    nextAssignee: "new",
  };
  return {
    id: "draft",
    claim: vi.fn().mockResolvedValue(snapshot),
    finish: vi.fn().mockResolvedValue(true),
    revalidate: vi.fn().mockResolvedValue(true),
    assign: vi.fn().mockResolvedValue("ACCEPTED"),
    verify: vi.fn().mockResolvedValue(true),
  };
}

it("records success only after reading the new assignee back", async () => {
  const input = fixture();
  expect(await executeDevMmAssignEffect(input)).toBe("APPLIED");
  expect(input.assign).toHaveBeenCalledOnce();
  expect(input.verify).toHaveBeenCalledWith({ issueKey: "RNDB2C-12", login: "new" });
  expect(input.finish).toHaveBeenCalledWith("draft", "APPLIED");
});

it("never sends when unclaimed or when revalidation fails", async () => {
  const unclaimed = fixture();
  unclaimed.claim.mockResolvedValue(null);
  expect(await executeDevMmAssignEffect(unclaimed)).toBe("NOT_CLAIMED");
  expect(unclaimed.finish).not.toHaveBeenCalled();
  const stale = fixture();
  stale.revalidate.mockResolvedValue(false);
  expect(await executeDevMmAssignEffect(stale)).toBe("NOT_SENT");
  expect(stale.assign).not.toHaveBeenCalled();
});

it("leaves an uncertain outcome unresolved rather than retrying", async () => {
  for (const failure of ["assign", "verify"] as const) {
    const input = fixture();
    input[failure].mockRejectedValue(new Error("network"));
    expect(await executeDevMmAssignEffect(input)).toBe("AMBIGUOUS");
    expect(input.assign).toHaveBeenCalledOnce();
    expect(input.finish).toHaveBeenCalledWith("draft", "AMBIGUOUS");
  }
  const mismatch = fixture();
  mismatch.verify.mockResolvedValue(false);
  expect(await executeDevMmAssignEffect(mismatch)).toBe("AMBIGUOUS");
});
