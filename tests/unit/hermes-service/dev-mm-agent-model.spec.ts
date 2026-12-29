import { expect, it, vi } from "vitest";

import { createDevMmAgentModel } from "../../../packages/runtime-composition/src/hermes/dev-mm-agent-model.ts";

it("sends tool schemas and parses native tool calls", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "one",
                    type: "function",
                    function: { name: "jira_search", arguments: '{"assignee":"ivan"}' },
                  },
                ],
              },
            },
          ],
        }),
      ),
    );
  const model = createDevMmAgentModel({
    endpoint: "https://model.test",
    model: "model",
    token: "token",
    fetch,
  });
  expect(
    await model({
      messages: [{ role: "user", content: "задачи Ивана" }],
      tools: [{ name: "jira_search", description: "Search", parameters: { type: "object" } }],
      signal: new AbortController().signal,
    }),
  ).toEqual({ toolCalls: [{ id: "one", name: "jira_search", arguments: { assignee: "ivan" } }] });
  const payload = JSON.parse(fetch.mock.calls[0]![1].body as string);
  expect(payload.tool_choice).toBe("auto");
  expect(payload.tools[0].function.name).toBe("jira_search");
  expect(payload.messages[0].content).toContain("a prepared preview or queued request is not a created task");
  expect(payload.messages[0].content).toContain("private chat with the bot");
  expect(payload.messages[0].content).toContain("Do not explain search mechanics");
  expect(payload.messages[0].content).toContain("If results are incomplete or ambiguous");
});

it("rejects invalid tool arguments and reports model HTTP failure", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  {
                    id: "one",
                    type: "function",
                    function: { name: "jira_search", arguments: "not json" },
                  },
                ],
              },
            },
          ],
        }),
      ),
    )
    .mockResolvedValueOnce(new Response(null, { status: 500 }));
  const model = createDevMmAgentModel({
    endpoint: "https://model.test",
    model: "model",
    token: "token",
    fetch,
  });
  const request = {
    messages: [{ role: "user" as const, content: "hi" }],
    tools: [],
    signal: new AbortController().signal,
  };
  await expect(model(request)).rejects.toThrow("MODEL_RESPONSE_INVALID");
  await expect(model(request)).rejects.toMatchObject({
    failure: { reasonCode: "MODEL_HTTP_ERROR", httpStatus: 500 },
  });
});
