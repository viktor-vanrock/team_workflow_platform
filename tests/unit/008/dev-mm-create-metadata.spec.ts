import { expect, it } from "vitest";

import { readDevMmCreatePriorities } from "../../../packages/runtime-composition/src/jira/dev-mm-create-metadata.ts";

const target = { projectId: "123", issueTypeId: "456" };
const metadata = (allowedValues: unknown) => ({
  projects: [{ id: "123", issuetypes: [{ id: "456", fields: { priority: { allowedValues } } }] }],
});

it("returns live priority ids and names for the configured project and issue type", () => {
  expect(readDevMmCreatePriorities(metadata([{ id: "7", name: "Важный" }, { id: "8", name: "Новый" }]), target))
    .toEqual([{ id: "7", name: "Важный" }, { id: "8", name: "Новый" }]);
});

it("fails closed on missing, duplicated or mismatched metadata", () => {
  for (const value of [
    {}, metadata([]), metadata([{ id: "7", name: "A" }, { id: "7", name: "B" }]),
    metadata([{ id: "7", name: "" }]), { projects: [{ id: "other", issuetypes: [] }] },
    { projects: [{ id: "123", issuetypes: [{ id: "other", fields: {} }] }] },
  ]) expect(() => readDevMmCreatePriorities(value, target)).toThrow("DEV_MM_JIRA_CREATE_METADATA_INVALID");
});
