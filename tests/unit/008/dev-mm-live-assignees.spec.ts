import { expect, it, vi } from "vitest";

import { readDevMmLiveAssignees } from "../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignees.ts";
import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({
  currentDevMmPollReadAuthority: vi.fn(),
}));

const task = {
  binding_id: "one",
  connection_id: "jira",
  external_entity_id: "123",
  classification: "INTERNAL",
  external_key: "QA-1",
  title: "Задача",
  status: "NEW",
};

function setup(tasks = [task]) {
  const manager = { query: vi.fn().mockResolvedValue(tasks) };
  const source = { transaction: async (fn: (value: typeof manager) => Promise<unknown>) => await fn(manager) };
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  const readIdentity = vi.fn(async () => ({ login: "ivan", displayName: "Иван Ивашкин" }));
  return { manager, input: { source: source as never, env: {}, authorId: "author", principalId: "principal", readIdentity } };
}

it("reads every linked task in Jira without requiring an external principal binding", async () => {
  const { manager, input } = setup([task, { ...task, binding_id: "two", external_entity_id: "124" }]);
  expect(await readDevMmLiveAssignees(input)).toMatchObject({
    state: "OK",
    assignees: [{ login: "ivan", displayName: "Иван Ивашкин", tasks: [{ binding_id: "one" }, { binding_id: "two" }] }],
  });
  expect(input.readIdentity).toHaveBeenCalledTimes(2);
  expect(manager.query.mock.calls[0]![0]).not.toContain("external_principal_bindings");
});

it("fails closed on a changed task set, inaccessible Jira, or revoked rights", async () => {
  const first = setup();
  first.input.readIdentity.mockImplementationOnce(async () => {
    first.manager.query.mockResolvedValueOnce([]);
    return { login: "ivan", displayName: "Иван Ивашкин" };
  });
  expect(await readDevMmLiveAssignees(first.input)).toEqual({ state: "CHANGED" });
  const second = setup();
  second.input.readIdentity.mockRejectedValueOnce(new Error("offline"));
  expect(await readDevMmLiveAssignees(second.input)).toEqual({ state: "UNAVAILABLE" });
  const third = setup();
  vi.mocked(currentDevMmPollReadAuthority).mockResolvedValueOnce({ state: "DENIED" });
  expect(await readDevMmLiveAssignees(third.input)).toEqual({ state: "DENIED" });
  expect(third.input.readIdentity).not.toHaveBeenCalled();
});

it("does not present an incomplete result when the task set exceeds its bound", async () => {
  const { input } = setup(Array.from({ length: 501 }, () => task));
  expect(await readDevMmLiveAssignees(input)).toEqual({ state: "TOO_MANY" });
  expect(input.readIdentity).not.toHaveBeenCalled();
});
