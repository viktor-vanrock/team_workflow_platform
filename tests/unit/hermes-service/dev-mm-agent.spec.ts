import { describe, expect, it, vi } from "vitest";

import { type DevMmAgentModel, runDevMmAgent } from "../../../packages/runtime-composition/src/hermes/dev-mm-agent.ts";
import { createDevMmJiraSkill } from "../../../packages/runtime-composition/src/hermes/dev-mm-jira-skill.ts";

describe("dev Mattermost agent", () => {
  const signal = () => new AbortController().signal;
  const tools = [
    { name: "jira_search", description: "Search Jira", parameters: {}, execute: vi.fn() },
  ];

  it("answers ordinary questions without invoking Jira", async () => {
    const model = vi.fn().mockResolvedValue({ answer: "2" });
    expect(
      await runDevMmAgent({
        messages: [{ role: "user", content: "1+1" }],
        tools,
        model,
        signal: signal(),
      }),
    ).toBe("2");
    expect(tools[0]!.execute).not.toHaveBeenCalled();
  });

  it("returns tool results to the model for a contextual answer", async () => {
    const execute = vi.fn().mockResolvedValue({ issues: [{ status: "BLOCKED" }] });
    const model = vi
      .fn<DevMmAgentModel>()
      .mockResolvedValueOnce({
        toolCalls: [{ id: "call1", name: "jira_search", arguments: { assignee: "ivan" } }],
      })
      .mockResolvedValueOnce({ answer: "BLOCKED" });
    expect(
      await runDevMmAgent({
        messages: [{ role: "user", content: "статусы задач Ивана" }],
        tools: [{ ...tools[0]!, execute }],
        model,
        signal: signal(),
      }),
    ).toBe("BLOCKED");
    expect(execute).toHaveBeenCalledWith({ assignee: "ivan" });
    expect(model.mock.calls[1]![0].messages.at(-1)).toEqual({
      role: "tool",
      toolCallId: "call1",
      content: '{"issues":[{"status":"BLOCKED"}]}',
    });
  });

  it("passes only verified awp-labelled Jira results back to Hermes", async () => {
    const search = vi
      .fn()
      .mockResolvedValue({
        startAt: 0,
        total: 1,
        issues: [
          {
            key: "AWP-1",
            fields: {
              labels: ["awp"],
              summary: "Task",
              status: { name: "BLOCKED" },
              assignee: null,
            },
          },
        ],
      });
    const skill = createDevMmJiraSkill({ authorize: vi.fn().mockResolvedValue(true), search });
    const model = vi
      .fn<DevMmAgentModel>()
      .mockResolvedValueOnce({ toolCalls: [{ id: "one", name: skill.name, arguments: {} }] })
      .mockResolvedValueOnce({ answer: "BLOCKED" });
    expect(
      await runDevMmAgent({
        messages: [{ role: "user", content: "покажи статусы" }],
        tools: [skill],
        model,
        signal: signal(),
      }),
    ).toBe("BLOCKED");
    expect(model.mock.calls[1]![0].messages.at(-1)).toEqual(
      expect.objectContaining({ content: expect.stringContaining("BLOCKED") }),
    );
    expect(search.mock.calls[0]![0].jql).toBe('labels = "awp" ORDER BY key ASC');
  });

  it("rejects unknown tools without executing any handler", async () => {
    const model = vi
      .fn()
      .mockResolvedValue({ toolCalls: [{ id: "call1", name: "delete_issue", arguments: {} }] });
    await expect(
      runDevMmAgent({
        messages: [{ role: "user", content: "hi" }],
        tools,
        model,
        signal: signal(),
      }),
    ).rejects.toThrow("TOOL_INVALID");
  });

  it("stops repeated tool calls rather than looping forever", async () => {
    const execute = vi.fn().mockResolvedValue({});
    let counter = 0;
    const model = vi.fn(async () => ({
      toolCalls: [{ id: `call${counter++}`, name: "jira_search", arguments: {} }],
    }));
    await expect(
      runDevMmAgent({
        messages: [{ role: "user", content: "hi" }],
        tools: [{ ...tools[0]!, execute }],
        model,
        signal: signal(),
      }),
    ).rejects.toThrow("STEP_LIMIT");
    expect(execute).toHaveBeenCalledTimes(8);
  });
});
