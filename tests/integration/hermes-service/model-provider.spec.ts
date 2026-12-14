import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import {
  createChatCompletionsModel,
  runProjectModel,
} from "../../../packages/runtime-composition/src/hermes/project-model.ts";
import { parseHermesRequest } from "../../../packages/runtime-composition/src/hermes/service-contract.ts";

let origin: string,
  status = 200,
  output: unknown = { key: "P-TEST", name: "Оплата", purpose: "Проверка возврата" },
  observed: Record<string, unknown>,
  requests: Record<string, unknown>[] = [],
  statuses: number[] = [],
  delayMs = 0,
  disconnect = false,
  rawContent: string | undefined;
const server = createServer((request, response) => {
  void (async () => {
    const chunks: Buffer[] = [];
    for await (const part of request) chunks.push(Buffer.from(part as Uint8Array));
    observed = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(observed);
    if (disconnect) {
      request.socket.destroy();
      return;
    }
    if (delayMs)
      await new Promise((resolve) => {
        setTimeout(resolve, delayMs);
      });
    response.writeHead(statuses.shift() ?? status, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        choices: [
          { finish_reason: "stop", message: { content: rawContent ?? JSON.stringify(output) } },
        ],
      }),
    );
  })().catch(() => response.destroy());
});
beforeEach(() => {
  status = 200;
  output = { key: "P-TEST", name: "Оплата", purpose: "Проверка возврата" };
  requests = [];
  statuses = [];
  delayMs = 0;
  disconnect = false;
  rawContent = undefined;
});
beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});
const input = () =>
  parseHermesRequest({
    schemaVersion: 1,
    workspaceId: randomUUID(),
    principalId: randomUUID(),
    dialogueId: randomUUID(),
    requestKey: randomUUID(),
    expectedVersion: 1,
    draft: { key: "P-TEST" },
    message: "Оплата",
  });
const model = (
  retryWithoutOptionalFieldsOn400 = false,
  addressRanges = ["127.0.0.1/32"],
  modelOrigin = origin,
  deadlineMs = 1000,
) =>
  createChatCompletionsModel({
    endpoint: `${modelOrigin}/v1/chat/completions`,
    model: "fixture",
    token: "fixture-model-only",
    retryWithoutOptionalFieldsOn400,
    network: {
      ref: { id: "hermes-test-network", version: 1, contentHash: `sha256:${"a".repeat(64)}` },
      mode: "LOCAL_FIXTURE",
      validUntil: new Date(Date.now() + 60000).toISOString(),
      deadlineMs,
      maximumRequestBytes: 16384,
      maximumResponseBytes: 32768,
      endpoints: [
        {
          origin: modelOrigin,
          addressRanges,
          routes: [
            { path: "/v1/chat/completions", match: "EXACT", methods: ["POST"], queryKeys: [] },
          ],
        },
      ],
    },
  });
it("uses real provider HTTP with minimized input and strict output", async () => {
  const request = input();
  expect(await runProjectModel(request, model())).toMatchObject({
    mode: "MODEL",
    draft: { name: "Оплата" },
  });
  expect(observed!).toMatchObject({
    model: "fixture",
    store: false,
    stream: false,
    response_format: { type: "json_object" },
  });
  expect(JSON.stringify(observed!)).not.toContain(request.principalId);
  expect(JSON.stringify(observed!)).not.toContain(request.workspaceId);
  expect(observed!).not.toHaveProperty("tools");
});
it("retries only HTTP 400 when enabled, omitting the three optional fields", async () => {
  statuses = [400, 200];
  expect((await runProjectModel(input(), model(true))).mode).toBe("MODEL");
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({
    store: false,
    max_completion_tokens: 1024,
    response_format: { type: "json_object" },
  });
  expect(requests[1]).not.toHaveProperty("store");
  expect(requests[1]).not.toHaveProperty("max_completion_tokens");
  expect(requests[1]).not.toHaveProperty("response_format");
  expect(requests[1]).toMatchObject({
    model: "fixture",
    stream: false,
    messages: requests[0]!.messages,
  });
});
it.each([
  { responseStatus: 400, retry: false },
  { responseStatus: 429, retry: true },
  { responseStatus: 500, retry: true },
])("does not retry status $responseStatus with retry=$retry", async ({ responseStatus, retry }) => {
  status = responseStatus;
  expect((await runProjectModel(input(), model(retry))).mode).toBe("DETERMINISTIC_FALLBACK");
  expect(requests).toHaveLength(1);
});
it("shares one deadline across both attempts", async () => {
  statuses = [400, 200];
  delayMs = 80;
  expect(await runProjectModel(input(), model(true), 120)).toMatchObject({
    mode: "DETERMINISTIC_FALLBACK",
    reasonCode: "MODEL_TIMEOUT",
  });
  expect(requests).toHaveLength(2);
});
it("does not retry a second 400", async () => {
  statuses = [400, 400, 200];
  expect((await runProjectModel(input(), model(true))).mode).toBe("DETERMINISTIC_FALLBACK");
  expect(requests).toHaveLength(2);
});
it("reports safe HTTP, format, network and policy failures without logging secrets", async () => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    status = 429;
    expect(await runProjectModel(input(), model())).toMatchObject({
      reasonCode: "MODEL_HTTP_ERROR",
      httpStatus: 429,
    });
    status = 200;
    rawContent = "SECRET-BODY-not-json";
    expect(await runProjectModel(input(), model())).toMatchObject({
      reasonCode: "MODEL_FORMAT_ERROR",
    });
    rawContent = undefined;
    output = { key: "P-TEST", grants: ["SECRET-VALIDATION"] };
    expect(await runProjectModel(input(), model())).toMatchObject({
      reasonCode: "MODEL_FORMAT_ERROR",
    });
    disconnect = true;
    expect(await runProjectModel(input(), model())).toMatchObject({
      reasonCode: "MODEL_NETWORK_ERROR",
    });
    disconnect = false;
    expect(await runProjectModel(input(), model(false, ["127.0.0.2/32"]))).toMatchObject({
      reasonCode: "MODEL_POLICY_DENIED",
    });
    const logs = log.mock.calls.map(([value]) => JSON.parse(String(value)));
    expect(logs).toEqual([
      { reasonCode: "MODEL_HTTP_ERROR", httpStatus: 429 },
      { reasonCode: "MODEL_FORMAT_ERROR" },
      { reasonCode: "MODEL_FORMAT_ERROR" },
      { reasonCode: "MODEL_NETWORK_ERROR" },
      { reasonCode: "MODEL_POLICY_DENIED" },
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      /SECRET|fixture-model-only|authorization|messages/iu,
    );
  } finally {
    log.mockRestore();
  }
});
it("classifies TLS failure and the network policy deadline", async () => {
  expect(
    await runProjectModel(
      input(),
      model(false, ["127.0.0.1/32"], origin.replace("http:", "https:")),
    ),
  ).toMatchObject({ reasonCode: "MODEL_NETWORK_ERROR" });
  delayMs = 100;
  expect(await runProjectModel(input(), model(false, ["127.0.0.1/32"], origin, 20))).toMatchObject({
    reasonCode: "MODEL_TIMEOUT",
  });
});
it("falls back on rate errors and unsafe provider output", async () => {
  status = 429;
  expect((await runProjectModel(input(), model())).mode).toBe("DETERMINISTIC_FALLBACK");
  status = 200;
  output = { key: "P-TEST", grants: ["admin"] };
  expect((await runProjectModel(input(), model())).mode).toBe("DETERMINISTIC_FALLBACK");
});
