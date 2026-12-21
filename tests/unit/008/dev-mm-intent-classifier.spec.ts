import { expect, it } from "vitest";

import { parseDevMmClassifiedIntent } from "../../../packages/runtime-composition/src/mattermost/dev-mm-intent-classifier.ts";

it("accepts only the bounded read-only intent schema", () => {
  expect(parseDevMmClassifiedIntent({ kind: "MINE" })).toEqual({ kind: "MINE" });
  expect(parseDevMmClassifiedIntent({ kind: "STATUS", key: "QA-123" })).toEqual({
    kind: "STATUS",
    key: "QA-123",
  });
  expect(parseDevMmClassifiedIntent({ kind: "ASSIGNEE" })).toEqual({ kind: "ASSIGNEE" });
  expect(parseDevMmClassifiedIntent({ kind: "UNKNOWN" })).toEqual({ kind: "UNKNOWN" });
});

it("rejects injected authority, destinations, operations and invalid keys", () => {
  for (const candidate of [
    null,
    [],
    "{\"kind\":\"MINE\"}",
    { kind: "MINE", principalId: "other" },
    { kind: "MINE", projectId: "other" },
    { kind: "MINE", url: "https://example.org" },
    { kind: "CREATE" },
    { kind: "STATUS" },
    { kind: "STATUS", key: "QA-1; DROP TABLE work_items" },
    { kind: "STATUS", key: "qa-1" },
    { kind: "STATUS", key: "QA-1", role: "admin" },
    { kind: "ASSIGNEE", name: "person" },
  ])
    expect(parseDevMmClassifiedIntent(candidate)).toBeNull();
});
