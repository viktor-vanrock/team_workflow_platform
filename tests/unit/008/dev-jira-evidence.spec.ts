import { describe, expect, it, vi } from "vitest";

import { assertDevJiraEvidenceExists } from "../../../apps/api/src/extensions/dev-jira-evidence.ts";

const scope = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
};
const dev = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };

describe("dev Jira probe pending", () => {
  it("returns an actionable conflict when worker evidence is absent", async () => {
    const source = { query: vi.fn().mockResolvedValue([]) };
    await expect(assertDevJiraEvidenceExists(source as never, scope, dev)).rejects.toMatchObject({
      status: 409,
      response: { code: "QA_JIRA_VALIDATION_EVIDENCE_PENDING" },
    });
    source.query.mockResolvedValue([{ "?column?": 1 }]);
    await expect(assertDevJiraEvidenceExists(source as never, scope, dev)).resolves.toBeUndefined();
  });
  it("requires available, unexpired evidence for the latest validation report", async () => {
    const source = { query: vi.fn().mockResolvedValue([]) };
    await expect(assertDevJiraEvidenceExists(source as never, scope, dev)).rejects.toMatchObject({
      response: { code: "QA_JIRA_VALIDATION_EVIDENCE_PENDING" },
    });
    const sql = source.query.mock.calls[0]![0] as string;
    expect(sql).toContain("ORDER BY created_at DESC,id DESC LIMIT 1");
    expect(sql).toContain("binding_ref->>'id'=$3::text");
    expect(sql).toContain("validation_report_ref->>'id'=report.id::text");
    expect(sql).toContain("binding_ref->>'contentHash'=report.content_hash");
    expect(sql).toContain("probe.status='AVAILABLE'");
    expect(sql).toContain("probe.valid_until>clock_timestamp()");
  });
  it("does not add queries outside the two flags or fixed project", async () => {
    const source = { query: vi.fn() };
    for (const env of [{}, { AWP_ENVIRONMENT: "NON_PROD" }, { AWP_SUPERADMIN_ENVIRONMENT: "dev" }])
      await assertDevJiraEvidenceExists(source as never, scope, env);
    await assertDevJiraEvidenceExists(source as never, { ...scope, projectId: "other" }, dev);
    expect(source.query).not.toHaveBeenCalled();
  });
});
