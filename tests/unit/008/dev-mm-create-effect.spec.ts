import { expect, it, vi } from "vitest";

import { createDevMmJiraEffect } from "../../../packages/runtime-composition/src/jira/dev-mm-create-effect.ts";

const draftId = "11111111-1111-4111-8111-111111111111";
function fixture() {
  const port = { lookup: vi.fn().mockResolvedValue({ state: "PROVEN_ABSENT" }),
    create: vi.fn().mockResolvedValue({ externalEntityId: "10" }), assertScope: vi.fn().mockResolvedValue(undefined),
    observe: vi.fn().mockResolvedValue({ externalEntityId: "10", externalDisplayKey: "TEST-7",
      externalRevisionToken: "1", authorityFieldsHash: "hash" }) };
  const revalidate = vi.fn().mockResolvedValue(true);
  const admit = vi.fn().mockResolvedValue(undefined);
  const run = createDevMmJiraEffect({ draftId, effectIdempotencyKey: "effect", port, revalidate, admit });
  const draft = { projectKey: "TEST", fields: { project: { id: "1" }, issuetype: { id: "2" },
    summary: "Title", priority: { id: "3" }, assignee: { name: "user" }, labels: ["awp"] } };
  return { run, draft, port, revalidate, admit };
}

it("uses the durable request protocol and keeps submitted priority and assignee", async () => {
  const { run, draft, port, admit } = fixture();
  expect(await run(draft)).toEqual({ issueKey: "TEST-7" });
  expect(port.lookup).toHaveBeenCalledWith("effect", draftId);
  expect(port.create).toHaveBeenCalledWith({ marker: "effect", sourceDraftId: draftId,
    fields: { summary: "Title", priority: { id: "3" }, assignee: { name: "user" }, labels: ["awp"] } });
  expect(admit).toHaveBeenCalledOnce();
  expect(port.assertScope).toHaveBeenCalledWith("10", draftId);
});

it("does not create on ambiguous lookup, stale draft or denied admission", async () => {
  const unknown = fixture();
  unknown.port.lookup.mockResolvedValue({ state: "UNKNOWN" });
  await expect(unknown.run(unknown.draft)).rejects.toThrow("EFFECT_AMBIGUOUS");
  expect(unknown.port.create).not.toHaveBeenCalled();
  const stale = fixture();
  stale.revalidate.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(stale.run(stale.draft)).rejects.toThrow("DRAFT_STALE");
  expect(stale.port.create).not.toHaveBeenCalled();
  const denied = fixture();
  denied.admit.mockRejectedValue(new Error("denied"));
  await expect(denied.run(denied.draft)).rejects.toThrow("denied");
  expect(denied.port.create).not.toHaveBeenCalled();
});
