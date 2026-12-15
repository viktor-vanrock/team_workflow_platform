import { describe, expect, it, vi } from "vitest";

import { PersistentJiraRequestCreatePort } from "../../../packages/connector-jira-persistence-typeorm/src/request-create.persistence.ts";

describe("Jira create outcome recovery", () => {
  const claim = { effectId: "effect", owner: "worker", token: "1", leaseUntil: new Date(Date.now() + 60000) };
  const input = { marker: "effect", sourceDraftId: "draft", fields: {} };
  it.each([false, true])("marks a failed create ambiguous only when explicitly enabled (%s)", async (enabled) => {
    const create = vi.fn().mockRejectedValue(new Error("response lost"));
    const effects = { markDraftCreateInProgress: vi.fn().mockResolvedValue(true), markCreateOutcomeUnknown: vi.fn(), recordCreated: vi.fn() };
    const port = new PersistentJiraRequestCreatePort({ create } as never, effects as never, claim, { ambiguousOnCreateFailure: enabled });
    await expect(port.create(input)).rejects.toThrow("response lost");
    expect(effects.markCreateOutcomeUnknown).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(effects.recordCreated).not.toHaveBeenCalled();
  });
  it("leaves a successful POST recoverable by lookup if recording the result fails", async () => {
    const effects = { markDraftCreateInProgress: vi.fn().mockResolvedValue(true), markCreateOutcomeUnknown: vi.fn(), recordCreated: vi.fn().mockRejectedValue(new Error("database stopped")) };
    const port = new PersistentJiraRequestCreatePort({ create: vi.fn().mockResolvedValue({ externalEntityId: "1" }) } as never, effects as never, claim, { ambiguousOnCreateFailure: true });
    await expect(port.create(input)).rejects.toThrow("database stopped");
    expect(effects.markCreateOutcomeUnknown).not.toHaveBeenCalled();
  });
});
