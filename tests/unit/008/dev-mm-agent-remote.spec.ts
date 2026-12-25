import { expect, it, vi } from "vitest";

import { devMmJiraToolDefinition } from "../../../packages/runtime-composition/src/hermes/dev-mm-jira-skill.ts";
import { createDevMmRemoteAgentModel } from "../../../packages/runtime-composition/src/mattermost/dev-mm-agent-remote.ts";

it("passes the bounded conversation to Hermes and parses a tool call", async () => {
  const request = vi
    .fn()
    .mockResolvedValue({
      toolCalls: [{ id: "one", name: "search_awp_jira_tasks", arguments: {} }],
    });
  const model = createDevMmRemoteAgentModel({ request });
  const signal = new AbortController().signal;
  const messages = [{ role: "user" as const, content: "задачи" }];
  await expect(model({ messages, tools: [devMmJiraToolDefinition], signal })).resolves.toEqual({
    toolCalls: [{ id: "one", name: "search_awp_jira_tasks", arguments: {} }],
  });
  expect(request).toHaveBeenCalledWith({ mode: "AGENT", messages }, signal);
});

it("rejects a tool call outside the available skill", async () => {
  const request = vi
    .fn()
    .mockResolvedValue({ toolCalls: [{ id: "one", name: "delete", arguments: {} }] });
  const model = createDevMmRemoteAgentModel({ request });
  await expect(
    model({
      messages: [{ role: "user", content: "hello" }],
      tools: [devMmJiraToolDefinition],
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("REMOTE_RESPONSE_INVALID");
});

it("rejects transcripts that exceed the Hermes protocol limit before the request", async () => {
  const request = vi.fn();
  const model = createDevMmRemoteAgentModel({ request });
  const messages = Array.from({ length: 4 }, () => ({ role: "user" as const, content: "я".repeat(1600) }));
  await expect(model({ messages, tools: [devMmJiraToolDefinition], signal: new AbortController().signal }))
    .rejects.toThrow("CONTEXT_LIMIT");
  expect(request).not.toHaveBeenCalled();
});
