import { expect, it, vi } from "vitest";

import { createDevMmJiraSkill } from "../../../packages/runtime-composition/src/hermes/dev-mm-jira-skill.ts";

const makeIssue = (number: number, name: string) => ({
  key: `AWP-${number}`,
  fields: { labels: ["awp"], summary: `Task ${number}`, status: { name: "Open" },
    assignee: { name: `user${number}`, displayName: name } },
});

it("searches names across pages without sending the name as JQL", async () => {
  const rows = Array.from({ length: 90 }, (_, index) => makeIssue(index + 1, index === 70 ? "Ивашкин Александр" : "Другой"));
  const search = vi.fn(async (query: { startAt: number; jql: string }) => ({
    startAt: query.startAt, total: rows.length, issues: rows.slice(query.startAt, query.startAt + 50),
  }));
  const skill = createDevMmJiraSkill({ search, authorize: vi.fn().mockResolvedValue(true) });
  const result = await skill.execute({ assigneeName: "ИВАШК" });
  expect(result).toEqual({ issues: [expect.objectContaining({ key: "AWP-71" })], hasMore: false, nextStartAt: null });
  expect(search).toHaveBeenCalledTimes(2);
  expect(search.mock.calls.every(([query]) => query.jql === 'labels = "awp" ORDER BY key ASC')).toBe(true);
});

it("returns a continuation instead of claiming no matches after the scan limit", async () => {
  const rows = Array.from({ length: 230 }, (_, index) => makeIssue(index + 1, "Другой"));
  const search = vi.fn(async (query: { startAt: number }) => ({
    startAt: query.startAt, total: rows.length, issues: rows.slice(query.startAt, query.startAt + 50),
  }));
  const skill = createDevMmJiraSkill({ search, authorize: vi.fn().mockResolvedValue(true) });
  const first = await skill.execute({ assigneeName: "Ивашк" }) as { issues: unknown[]; hasMore: boolean; nextStartAt: number };
  expect(first.issues).toEqual([]);
  expect(first.hasMore).toBe(true);
  expect(first.nextStartAt).toBeGreaterThan(0);
  expect(search).toHaveBeenCalledTimes(4);
});

it("continues without dropping matching issues when the result size is bounded", async () => {
  const rows = Array.from({ length: 90 }, (_, index) => {
    const issue = makeIssue(index + 1, "Ивашкин");
    issue.fields.summary = "текст".repeat(50);
    return issue;
  });
  const search = vi.fn(async (query: { startAt: number }) => ({
    startAt: query.startAt, total: rows.length, issues: rows.slice(query.startAt, query.startAt + 50),
  }));
  const skill = createDevMmJiraSkill({ search, authorize: vi.fn().mockResolvedValue(true) });
  let startAt = 0;
  const keys: string[] = [];
  for (let attempt = 0; attempt < 15; attempt++) {
    const page = await skill.execute({ assigneeName: "Ивашк", startAt }) as {
      issues: { key: string }[]; hasMore: boolean; nextStartAt: number | null;
    };
    keys.push(...page.issues.map((issue) => issue.key));
    if (!page.hasMore) break;
    expect(page.nextStartAt).not.toBeNull();
    startAt = page.nextStartAt!;
  }
  expect(keys).toEqual(rows.map((row) => row.key));
});

it("rejects invalid filters before searching", async () => {
  const search = vi.fn();
  const skill = createDevMmJiraSkill({ search, authorize: vi.fn().mockResolvedValue(true) });
  await expect(skill.execute({ assigneeName: " " })).rejects.toThrow("INPUT_INVALID");
  await expect(skill.execute({ assigneeName: "Ива", jql: "project=OTHER" })).rejects.toThrow("INPUT_INVALID");
  expect(search).not.toHaveBeenCalled();
});

it("rechecks access and rejects pages without the awp label", async () => {
  const row = makeIssue(1, "Ивашкин");
  row.fields.labels = ["other"];
  const skill = createDevMmJiraSkill({ search: vi.fn().mockResolvedValue({ startAt: 0, total: 1, issues: [row] }),
    authorize: vi.fn().mockResolvedValue(true) });
  await expect(skill.execute({ assigneeName: "Ива" })).rejects.toThrow("RESPONSE_INVALID");
});
