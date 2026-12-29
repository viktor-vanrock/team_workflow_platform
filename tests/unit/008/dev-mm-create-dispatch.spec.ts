import { expect, it, vi } from "vitest";

import { dispatchDevMmCreate } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-dispatch.ts";

function fixture() {
  const draft = { summary: "Задача", priority: { id: "1" } };
  const store = { claim: vi.fn().mockResolvedValue(draft), finish: vi.fn().mockResolvedValue(true) };
  const revalidate = vi.fn().mockResolvedValue(true);
  const create = vi.fn().mockResolvedValue({ issueKey: "TEST-123" });
  const verify = vi.fn().mockResolvedValue(true);
  return { input: { draftId: "draft", store, revalidate, create, verify }, draft, store, revalidate, create, verify };
}

it("sends only the atomically claimed draft and records the returned issue", async () => {
  const { input, draft, store, create } = fixture();
  await expect(dispatchDevMmCreate(input)).resolves.toEqual({ state: "CREATED", issueKey: "TEST-123" });
  expect(create).toHaveBeenCalledExactlyOnceWith(draft);
  expect(store.finish).toHaveBeenCalledExactlyOnceWith("draft", { state: "CREATED", issueKey: "TEST-123" });
});

it("keeps the returned key for manual reconciliation when read-back fails", async () => {
  for (const result of [false, new Error("read unavailable")]) {
    const { input, store, verify, create } = fixture();
    if (result instanceof Error) verify.mockRejectedValue(result);
    else verify.mockResolvedValue(result);
    expect(await dispatchDevMmCreate(input)).toEqual({ state: "AMBIGUOUS" });
    expect(verify).toHaveBeenCalledWith(expect.anything(), "TEST-123");
    expect(store.finish).toHaveBeenCalledWith("draft", { state: "AMBIGUOUS", issueKey: "TEST-123" });
    expect(create).toHaveBeenCalledTimes(1);
  }
});

it("does not send a draft that another worker already claimed", async () => {
  const { input, store, revalidate, create } = fixture();
  store.claim.mockResolvedValue(null);
  await expect(dispatchDevMmCreate(input)).resolves.toEqual({ state: "NOT_CLAIMED" });
  expect(create).not.toHaveBeenCalled();
  expect(revalidate).not.toHaveBeenCalled();
  expect(store.finish).not.toHaveBeenCalled();
});

it("does not send when the confirmed draft is stale or cannot be revalidated", async () => {
  for (const fails of [false, new Error("access denied")]) {
    const { input, store, revalidate, create } = fixture();
    if (fails instanceof Error) revalidate.mockRejectedValue(fails);
    else revalidate.mockResolvedValue(fails);
    await expect(dispatchDevMmCreate(input)).resolves.toEqual({ state: "NOT_SENT" });
    expect(create).not.toHaveBeenCalled();
    expect(store.finish).toHaveBeenCalledExactlyOnceWith("draft", { state: "NOT_SENT" });
  }
});

it("records an ambiguous outcome without retrying after an error or invalid response", async () => {
  for (const result of [new Error("timeout"), { issueKey: "invalid" }]) {
    const { input, store, create } = fixture();
    if (result instanceof Error) create.mockRejectedValue(result);
    else create.mockResolvedValue(result);
    await expect(dispatchDevMmCreate(input)).resolves.toEqual({ state: "AMBIGUOUS" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(store.finish).toHaveBeenCalledExactlyOnceWith("draft", { state: "AMBIGUOUS" });
  }
});

it("never retries the external effect when recording the result fails", async () => {
  const { input, store, create } = fixture();
  store.finish.mockRejectedValue(new Error("database unavailable"));
  await expect(dispatchDevMmCreate(input)).rejects.toThrow("database unavailable");
  expect(create).toHaveBeenCalledTimes(1);
  expect(store.finish).toHaveBeenCalledTimes(1);
});
