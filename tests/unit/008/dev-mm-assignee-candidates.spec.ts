import { expect, it, vi } from "vitest";

import {
  hasDevMmCompleteAssigneeCoverage,
  matchDevMmAssigneeCandidates,
  readDevMmAssigneeCandidates,
  suggestDevMmAssigneeCandidates,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-assignee-candidates.ts";
import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";

vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({ currentDevMmPollReadAuthority: vi.fn() }),
);

const authorId = "a".repeat(26);
const candidate = {
  binding_id: "binding",
  connection_id: "connection",
  login: "ivan",
  external_entity_id: "42",
  classification: "INTERNAL",
};

it("requires complete projected assignee coverage and current classification access", async () => {
  const { source, manager } = setup([{ classification_key: "INTERNAL", uncovered: false }]);
  const input = { source: source as never, env: {}, authorId, principalId: "principal" };
  expect(await hasDevMmCompleteAssigneeCoverage(input)).toBe(true);
  expect(manager.query.mock.calls[0]![0]).toContain("p.id IS NULL");
  manager.query.mockResolvedValue([{ classification_key: "INTERNAL", uncovered: true }]);
  expect(await hasDevMmCompleteAssigneeCoverage(input)).toBe(false);
  vi.mocked(currentDevMmPollReadAuthority)
    .mockResolvedValueOnce({ state: "ALLOWED", principalId: "principal" })
    .mockResolvedValueOnce({ state: "DENIED" });
  expect(await hasDevMmCompleteAssigneeCoverage(input)).toBe(false);
});

it("matches only names actually present in the question and keeps all exact matches", () => {
  const people = [
    { bindingId: "1", login: "ivan1", displayName: "Иван Петров" },
    { bindingId: "2", login: "ivan2", displayName: "Иван Сидоров" },
    { bindingId: "3", login: "ivan3", displayName: "Иванна Петрова" },
  ];
  expect(matchDevMmAssigneeCandidates("Сколько задач у Ивана?", "Иван", people)).toEqual([]);
  expect(matchDevMmAssigneeCandidates("Сколько задач у Иван?", "иван", people)).toEqual(
    people.slice(0, 2),
  );
  expect(matchDevMmAssigneeCandidates("Задачи Иван Петров", "Иван Петров", people)).toEqual([
    people[0],
  ]);
  expect(matchDevMmAssigneeCandidates("Задачи Иванна", "Иван", people)).toEqual([]);
  expect(matchDevMmAssigneeCandidates("Задачи Иван", "Иван", [people[0]!, people[0]!])).toEqual([]);
});

it("suggests possible inflected names without selecting a Jira account", () => {
  const people = [
    { bindingId: "1", login: "ivan1", displayName: "Иван Петров" },
    { bindingId: "2", login: "ivan2", displayName: "Иван Сидоров" },
    { bindingId: "3", login: "anna", displayName: "Анна Иванова" },
  ];
  expect(suggestDevMmAssigneeCandidates("сколько задач у Ивана", "Ивана", people)).toEqual(
    people.slice(0, 2),
  );
  expect(suggestDevMmAssigneeCandidates("сколько задач у Анны", "Анны", people)).toEqual([
    people[2],
  ]);
  expect(suggestDevMmAssigneeCandidates("сколько задач у Анны", "Ивана", people)).toEqual([]);
});

function setup(rows: unknown[] = [candidate]) {
  let inTransaction = false;
  const manager = { query: vi.fn().mockResolvedValue(rows) };
  const source = {
    transaction: async (operation: (value: typeof manager) => Promise<unknown>) => {
      inTransaction = true;
      try {
        return await operation(manager);
      } finally {
        inTransaction = false;
      }
    },
  };
  const readIdentity = vi.fn(async () => {
    expect(inTransaction).toBe(false);
    return { login: "ivan", displayName: "Иван Петров" };
  });
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  return { source, manager, readIdentity };
}

it("reads identities only for verified assignees of linked AWP tasks", async () => {
  const { source, manager, readIdentity } = setup();
  expect(
    await readDevMmAssigneeCandidates({ source: source as never, env: {}, authorId, readIdentity }),
  ).toEqual({
    state: "OK",
    principalId: "principal",
    candidates: [{ bindingId: "binding", login: "ivan", displayName: "Иван Петров" }],
  });
  expect(readIdentity).toHaveBeenCalledWith({ connectionId: "connection", externalEntityId: "42" });
  expect(manager.query.mock.calls[0]![0]).toContain("e.state='VERIFIED'");
  expect(manager.query.mock.calls[0]![0]).toContain("b.project_id=$2");
  expect(manager.query.mock.calls[0]![0]).toContain("LIMIT 11");
  expect(currentDevMmPollReadAuthority).toHaveBeenCalledTimes(6);
});

it("stops before contacting Jira when the candidate set is too large", async () => {
  const { source, readIdentity } = setup(Array.from({ length: 11 }, () => candidate));
  expect(
    await readDevMmAssigneeCandidates({ source: source as never, env: {}, authorId, readIdentity }),
  ).toEqual({ state: "TOO_MANY" });
  expect(readIdentity).not.toHaveBeenCalled();
});

it("discards candidates if permissions or task links change during the Jira read", async () => {
  const { source, manager, readIdentity } = setup();
  readIdentity.mockImplementationOnce(async () => {
    manager.query.mockResolvedValueOnce([]);
    return { login: "ivan", displayName: "Иван Петров" };
  });
  expect(
    await readDevMmAssigneeCandidates({ source: source as never, env: {}, authorId, readIdentity }),
  ).toEqual({ state: "CHANGED" });

  const next = setup();
  next.readIdentity.mockImplementationOnce(async () => {
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" });
    return { login: "ivan", displayName: "Иван Петров" };
  });
  expect(
    await readDevMmAssigneeCandidates({
      source: next.source as never,
      env: {},
      authorId,
      readIdentity: next.readIdentity,
    }),
  ).toEqual({ state: "DENIED" });
});

it("does not guess when Jira returns a different assignee or no name", async () => {
  const { source, readIdentity } = setup();
  readIdentity.mockResolvedValueOnce({ login: "other", displayName: "Иван Петров" });
  expect(
    await readDevMmAssigneeCandidates({ source: source as never, env: {}, authorId, readIdentity }),
  ).toEqual({ state: "UNAVAILABLE" });
});
