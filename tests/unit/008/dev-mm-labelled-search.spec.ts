import { describe, expect, it, vi } from "vitest";

import { createDevMmLabelledSearch } from "../../../packages/runtime-composition/src/jira/dev-mm-labelled-search.ts";

const issue = {
  key: "AWP-1",
  fields: {
    labels: ["awp"],
    summary: "Task",
    status: { name: "Open" },
    assignee: { name: "ivan", displayName: "Иван" },
  },
};

describe("dev Mattermost labelled Jira search", () => {
  it("constructs a constrained query and returns the verified Jira facts", async () => {
    const authorize = vi.fn().mockResolvedValue(true);
    const search = vi.fn().mockResolvedValue({ startAt: 0, total: 1, issues: [issue] });
    const run = createDevMmLabelledSearch({ authorize, search });
    expect(await run({ assignee: "ivan" })).toEqual({
      issues: [
        {
          key: "AWP-1",
          summary: "Task",
          status: "Open",
          assignee: { login: "ivan", displayName: "Иван" },
        },
      ],
      nextStartAt: null,
      hasMore: false,
    });
    expect(search).toHaveBeenCalledWith({
      jql: 'labels = "awp" AND assignee = "ivan" ORDER BY key ASC',
      fields: "summary,status,assignee,labels",
      startAt: 0,
      maxResults: 50,
    });
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it("rejects query injection and does not call Jira", async () => {
    const search = vi.fn();
    const run = createDevMmLabelledSearch({ authorize: vi.fn().mockResolvedValue(true), search });
    await expect(run({ assignee: 'ivan" OR labels != "awp' })).rejects.toThrow("INPUT_INVALID");
    await expect(run({ key: "AWP-1 OR 1=1" })).rejects.toThrow("INPUT_INVALID");
    await expect(run({ jql: "project = OTHER" } as never)).rejects.toThrow("INPUT_INVALID");
    expect(search).not.toHaveBeenCalled();
  });

  it("fails closed if Jira returns a task without the required label", async () => {
    const search = vi
      .fn()
      .mockResolvedValue({
        startAt: 0,
        total: 1,
        issues: [{ ...issue, fields: { ...issue.fields, labels: ["other"] } }],
      });
    await expect(
      createDevMmLabelledSearch({ authorize: vi.fn().mockResolvedValue(true), search })({}),
    ).rejects.toThrow("RESPONSE_INVALID");
  });

  it("checks the requested key and assignee in the returned data", async () => {
    const search = vi.fn().mockResolvedValue({ startAt: 0, total: 1, issues: [issue] });
    const run = createDevMmLabelledSearch({ authorize: vi.fn().mockResolvedValue(true), search });
    await expect(run({ key: "AWP-2" })).rejects.toThrow("RESPONSE_INVALID");
    await expect(run({ assignee: "other" })).rejects.toThrow("RESPONSE_INVALID");
  });

  it("does not return results if access is revoked during the read", async () => {
    const authorize = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const search = vi.fn().mockResolvedValue({ startAt: 0, total: 1, issues: [issue] });
    await expect(createDevMmLabelledSearch({ authorize, search })({})).rejects.toThrow("DENIED");
  });

  it("exposes pagination and reports a truncated upper boundary", async () => {
    const search = vi.fn().mockResolvedValue({ startAt: 10000, total: 10002, issues: [issue] });
    const run = createDevMmLabelledSearch({ authorize: vi.fn().mockResolvedValue(true), search });
    expect(await run({ startAt: 10000 })).toEqual(
      expect.objectContaining({ nextStartAt: null, hasMore: true }),
    );
  });

  it("paginates large results without dropping tasks or claiming completeness", async () => {
    const rows = Array.from({ length: 8 }, (_, index) => ({
      ...issue,
      key: `AWP-${index + 1}`,
      fields: { ...issue.fields, summary: "я".repeat(700) },
    }));
    const search = vi.fn(async ({ startAt }: { startAt: number }) => ({
      startAt,
      total: rows.length,
      issues: rows.slice(startAt),
    }));
    const run = createDevMmLabelledSearch({ authorize: vi.fn().mockResolvedValue(true), search });
    const first = await run({});
    expect(first.issues.length).toBeGreaterThan(0);
    expect(first.issues.length).toBeLessThan(rows.length);
    expect(first.hasMore).toBe(true);
    expect(first.nextStartAt).toBe(first.issues.length);
    const second = await run({ startAt: first.nextStartAt! });
    expect(second.issues[0]?.key).toBe(rows[first.issues.length]?.key);
  });

  it("reports an oversized individual issue rather than silently omitting it", async () => {
    const search = vi.fn().mockResolvedValue({
      startAt: 0,
      total: 1,
      issues: [{ ...issue, fields: { ...issue.fields, summary: "я".repeat(4000) } }],
    });
    await expect(createDevMmLabelledSearch({ authorize: vi.fn().mockResolvedValue(true), search })({}))
      .rejects.toThrow("ISSUE_TOO_LARGE");
  });
});
