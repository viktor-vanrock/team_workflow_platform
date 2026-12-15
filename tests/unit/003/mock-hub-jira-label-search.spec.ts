import { describe, expect, it } from "vitest";

import { JiraController } from "../../../apps/mock-hub/src/jira/jira.controller.ts";
import { InMemoryJiraRepository, JiraMockService } from "../../../apps/mock-hub/src/jira/jira.repository.ts";
import { JiraScenarioController } from "../../../apps/mock-hub/src/jira/jira-scenarios.ts";

describe("Mock Hub Jira LABEL search", () => {
  it("matches both labels and project regardless of label clause order", async () => {
    const controller = new JiraController(new JiraMockService(new InMemoryJiraRepository()), new JiraScenarioController());
    const create = async (project: string, labels: string[]) => await controller.create({
      fields: { project: { id: project }, issuetype: { id: "10000" }, labels },
    });
    const expected = await create("20803", ["awp-draft1", "awp-p-project1"]);
    await create("20803", ["awp-draft1", "awp-p-other"]);
    await create("other", ["awp-draft1", "awp-p-project1"]);
    for (const jql of [
      'project = "RNDB2C" AND labels = "awp-draft1" AND labels = "awp-p-project1"',
      'project = "RNDB2C" AND labels = "awp-p-project1" AND labels = "awp-draft1"',
    ]) {
      expect(await controller.search(undefined, jql)).toMatchObject({ issues: [{ id: expected.id }], total: 1 });
    }
    expect(await controller.search(undefined, 'project = "RNDB2C" AND labels = "awp-p-other" AND labels = "awp-draft2"')).toMatchObject({ issues: [], total: 0 });
  });
});
