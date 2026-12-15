import { describe, expect, it } from "vitest";

import { JiraController } from "../../../apps/mock-hub/src/jira/jira.controller.ts";
import { InMemoryJiraRepository, JiraMockService } from "../../../apps/mock-hub/src/jira/jira.repository.ts";
import { JiraScenarioController } from "../../../apps/mock-hub/src/jira/jira-scenarios.ts";

describe("Mock Hub Jira LABEL search", () => {
  it("exposes the demo project and only the requested probe permissions", async () => {
    const controller = new JiraController(new JiraMockService(new InMemoryJiraRepository()), new JiraScenarioController());
    expect(await controller.demoProject()).toEqual({ id: "20803", key: "RNDB2C" });
    expect(await controller.demoPermissions("RNDB2C", "BROWSE_PROJECTS,CREATE_ISSUES")).toEqual({ permissions: {
      BROWSE_PROJECTS: { havePermission: true }, CREATE_ISSUES: { havePermission: true },
    } });
    await expect(controller.demoPermissions("OTHER", "BROWSE_PROJECTS")).rejects.toThrow();
    await expect(controller.demoPermissions("RNDB2C", "ADMINISTER")).rejects.toThrow();
  });
  it("matches both labels and project regardless of label clause order", async () => {
    const controller = new JiraController(new JiraMockService(new InMemoryJiraRepository()), new JiraScenarioController());
    const create = async (project: string, labels: string[]) => await controller.create({
      fields: { project: { id: project }, issuetype: { id: "10000" }, labels },
    });
    const expected = await create("20803", ["awp-draft1", "awp-p-project1"]);
    expect(await controller.issue(expected.id)).toMatchObject({
      fields: { project: { id: "20803" }, reporter: { name: "tuz_rndml_awp" } },
    });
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
