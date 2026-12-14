import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { createHermesServer } from "../../../apps/hermes/src/server.ts";
import { HermesModelFailure } from "../../../packages/runtime-composition/src/hermes/failure.ts";
import {
  parseHermesContextRequest,
  parseHermesContextResponse,
} from "../../../packages/runtime-composition/src/hermes/project-context.ts";
import {
  createHermesContextClient,
  createHermesDialogueClient,
} from "../../../packages/runtime-composition/src/hermes/service-client.ts";
import {
  hermesObject,
  parseHermesProposal,
  parseHermesRequest,
} from "../../../packages/runtime-composition/src/hermes/service-contract.ts";

const token = "local-hermes-test-only-token-32-bytes";
const server = createHermesServer({ token, port: 3020, mode: "deterministic", ready: () => true });
let origin: string;
beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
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
    message: "Создай проект «Магазин» для проверки заказов",
  });
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
it("serves a real standalone dialogue through the internal client", async () => {
  const client = createHermesDialogueClient({
    AWP_HERMES_URL: origin,
    AWP_ENVIRONMENT: "LOCAL",
    AWP_HERMES_LOCAL_TOKEN: token,
  });
  expect(await client.ready()).toBe(true);
  expect(await client.advance(input())).toMatchObject({
    mode: "DETERMINISTIC",
    state: "READY",
    draft: { name: "Магазин", purpose: "проверки заказов" },
  });
  const health = await (await fetch(`${origin}/health/ready`)).text();
  expect(health).not.toContain(token);
});
it("rejects unauthorized, foreign fields, wrong schemas and oversized requests", async () => {
  expect(
    (
      await fetch(`${origin}/v1/project-dialogue`, {
        method: "POST",
        body: JSON.stringify(input()),
      })
    ).status,
  ).toBe(401);
  for (const invalid of [
    { ...input(), schemaVersion: 2 },
    { ...input(), grants: ["admin"] },
    { ...input(), draft: { key: "../bad" } },
  ])
    expect(
      (
        await fetch(`${origin}/v1/project-dialogue`, {
          method: "POST",
          headers,
          body: JSON.stringify(invalid),
        })
      ).status,
    ).toBe(400);
  expect(
    (
      await fetch(`${origin}/v1/project-dialogue`, {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "a".repeat(17000) }),
      })
    ).status,
  ).toBe(413);
});
it("falls back on an unavailable or unauthenticated service", async () => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  const client = createHermesDialogueClient({
    AWP_HERMES_URL: origin,
    AWP_ENVIRONMENT: "LOCAL",
    AWP_HERMES_LOCAL_TOKEN: "wrong-token-that-still-has-32-characters",
  });
  expect(await client.ready()).toBe(false);
  expect(await client.advance(input())).toMatchObject({
    mode: "DETERMINISTIC_FALLBACK",
    reasonCode: "SERVICE_UNAVAILABLE",
    state: "READY",
  });
  expect(log.mock.calls).toEqual([[JSON.stringify({ reasonCode: "SERVICE_UNAVAILABLE" })]]);
  expect(JSON.stringify(log.mock.calls)).not.toContain("wrong-token");
  log.mockRestore();
});
it("negotiates diagnostics while preserving both legacy Hermes response contracts", async () => {
  const failing = () => {
    throw new HermesModelFailure({ reasonCode: "MODEL_HTTP_ERROR", httpStatus: 503 });
  };
  const failureServer = createHermesServer({
    token,
    port: 3020,
    mode: "openai-compatible",
    ready: () => true,
    model: async () => failing(),
    jsonModel: async () => failing(),
  });
  await new Promise<void>((resolve) => {
    failureServer.listen(0, "127.0.0.1", resolve);
  });
  const failureOrigin = `http://127.0.0.1:${(failureServer.address() as { port: number }).port}`;
  const env = {
    AWP_HERMES_URL: failureOrigin,
    AWP_ENVIRONMENT: "LOCAL",
    AWP_HERMES_LOCAL_TOKEN: token,
  };
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const project = input();
    const legacyProject = await (
      await fetch(`${failureOrigin}/v1/project-dialogue`, {
        method: "POST",
        headers,
        body: JSON.stringify(project),
      })
    ).json();
    hermesObject(legacyProject, [
      "schemaVersion",
      "requestHash",
      "draft",
      "state",
      "reply",
      "mode",
      "reasonCode",
    ]);
    expect(legacyProject).toMatchObject({
      mode: "DETERMINISTIC_FALLBACK",
      reasonCode: "MODEL_UNAVAILABLE",
    });
    expect(parseHermesProposal(legacyProject, project).reasonCode).toBe("MODEL_UNAVAILABLE");
    expect(await createHermesDialogueClient(env).advance(project)).toMatchObject({
      reasonCode: "MODEL_HTTP_ERROR",
      httpStatus: 503,
    });

    const context = parseHermesContextRequest({
      schemaVersion: 1,
      requestKey: randomUUID(),
      operation: "ask",
      message: "Вопрос",
      context: {
        workspaceId: randomUUID(),
        projectId: randomUUID(),
        version: 1,
        key: "ALPHA",
        name: "Альфа",
        purpose: "Проверка",
        stage: "DRAFT",
        capability: "MANUAL_ONLY",
      },
    });
    const legacyContext = await (
      await fetch(`${failureOrigin}/v1/project-context`, {
        method: "POST",
        headers,
        body: JSON.stringify(context),
      })
    ).json();
    hermesObject(legacyContext, ["schemaVersion", "requestHash", "mode", "answer", "proposal"]);
    expect(parseHermesContextResponse(legacyContext, context).mode).toBe("DETERMINISTIC_FALLBACK");
    expect(await createHermesContextClient(env).respond(context)).toMatchObject({
      reasonCode: "MODEL_HTTP_ERROR",
      httpStatus: 503,
    });
  } finally {
    log.mockRestore();
    failureServer.closeAllConnections();
    await new Promise<void>((resolve) => {
      failureServer.close(() => resolve());
    });
  }
});
