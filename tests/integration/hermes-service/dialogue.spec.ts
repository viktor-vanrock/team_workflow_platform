import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { createHermesServer } from "../../../apps/hermes/src/server.ts";
import { evidenceContentHash } from "../../../packages/competency-qa/src/domain/evidence-manifest-v2.ts";
import { HermesModelFailure } from "../../../packages/runtime-composition/src/hermes/failure.ts";
import { localPersonaIds } from "../../../packages/runtime-composition/src/seed/local-seed.ts";
import { startBindingHttpFixture } from "../../support/007-binding-http-fixture.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

let f: Awaited<ReturnType<typeof startBindingHttpFixture>>;
let entered: () => void, release: (value: unknown) => void;
const token = "hermes-dialogue-test-token-32-characters";
let calls = 0;
const server = createHermesServer({
  token,
  port: 3020,
  mode: "openai-compatible",
  ready: () => true,
  model: async () => {
    calls++;
    entered();
    const result = await new Promise((resolve) => {
      release = resolve;
    });
    if (result instanceof Error) throw result;
    return result;
  },
});
it("preserves the model diagnostics in the message response and replay receipt", async () => {
  const id = randomUUID();
  expect((await f.dialogueRequest("", { id })).status).toBe(201);
  const body = { expectedVersion: 1, requestKey: randomUUID(), message: "Проект оплаты" };
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const before = calls;
  const pending = f.dialogueRequest(`/${id}/messages`, body);
  await waiting;
  release({
    key: `P-${id.replaceAll("-", "").slice(0, 16).toUpperCase()}`,
    name: "Оплата",
    purpose: "Проверка",
  });
  const first = await pending;
  expect(first.status).toBe(201);
  const firstBody = first.body;
  expect(firstBody.hermes).toEqual({ mode: "MODEL" });
  const replay = await f.dialogueRequest(`/${id}/messages`, body);
  expect(replay.body).toEqual(firstBody);
  expect(calls).toBe(before + 1);
});
it("preserves the fallback reason on replay without invoking Hermes again", async () => {
  const id = randomUUID();
  expect((await f.dialogueRequest("", { id })).status).toBe(201);
  const body = { expectedVersion: 1, requestKey: randomUUID(), message: "Проект оплаты" };
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const before = calls;
  const pending = f.dialogueRequest(`/${id}/messages`, body);
  await waiting;
  release({ key: "P-TEST", grants: ["admin"] });
  const first = await pending;
  expect(first.status).toBe(201);
  expect(first.body.hermes).toEqual({
    mode: "DETERMINISTIC_FALLBACK",
    reasonCode: "MODEL_FORMAT_ERROR",
  });
  const replay = await f.dialogueRequest(`/${id}/messages`, body);
  expect(replay.body).toEqual(first.body);
  expect(calls).toBe(before + 1);
});
it("preserves an HTTP failure status in the replay receipt", async () => {
  const id = randomUUID();
  expect((await f.dialogueRequest("", { id })).status).toBe(201);
  const body = { expectedVersion: 1, requestKey: randomUUID(), message: "Проект оплаты" };
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const before = calls;
  const pending = f.dialogueRequest(`/${id}/messages`, body);
  await waiting;
  release(new HermesModelFailure({ reasonCode: "MODEL_HTTP_ERROR", httpStatus: 503 }));
  const first = await pending;
  expect(first.status).toBe(201);
  expect(first.body.hermes).toEqual({
    mode: "DETERMINISTIC_FALLBACK",
    reasonCode: "MODEL_HTTP_ERROR",
    httpStatus: 503,
  });
  const replay = await f.dialogueRequest(`/${id}/messages`, body);
  expect(replay.body).toEqual(first.body);
  expect(calls).toBe(before + 1);
});
it("replays an older receipt without hermes diagnostics", async () => {
  const id = randomUUID();
  const start = await f.dialogueRequest("", { id });
  expect(start.status).toBe(201);
  const body = { expectedVersion: 1, requestKey: randomUUID(), message: "Проект оплаты" };
  const legacyResponse = { ...start.body, version: 2 };
  expect(legacyResponse).not.toHaveProperty("hermes");
  const requestHash = evidenceContentHash({
    confirm: false,
    expectedVersion: body.expectedVersion,
    message: body.message,
  });
  await f.source.query(
    "INSERT INTO project_dialogue_commands(dialogue_id,request_key,request_hash,response) VALUES($1,$2,$3,$4)",
    [id, body.requestKey, requestHash, JSON.stringify(legacyResponse)],
  );
  const before = calls;
  const replay = await f.dialogueRequest(`/${id}/messages`, body);
  expect(replay.status).toBe(201);
  expect(replay.body).toEqual(legacyResponse);
  expect(calls).toBe(before);
});
beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  vi.stubEnv("AWP_ENVIRONMENT", "LOCAL");
  vi.stubEnv("AWP_HERMES_URL", `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  vi.stubEnv("AWP_HERMES_LOCAL_TOKEN", token);
  f = await startBindingHttpFixture(POSTGRES_TEST_IMAGES[0]!);
}, 120000);
afterAll(async () => {
  await f?.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  vi.unstubAllEnvs();
});
it("does not hold authorization locks during model I/O and rechecks revoked rights", async () => {
  const id = randomUUID();
  expect((await f.dialogueRequest("", { id })).status).toBe(201);
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const response = f.dialogueRequest(`/${id}/messages`, {
    expectedVersion: 1,
    requestKey: randomUUID(),
    message: "Проект оплаты",
  });
  await waiting;
  // This mutation must finish while the model is still pending, then deny its late result.
  await f.source.transaction(async (manager) => {
    await manager.query("SET LOCAL lock_timeout='500ms'");
    await manager.query(
      "UPDATE role_assignments SET revoked_at=clock_timestamp(),row_version=row_version+1 WHERE workspace_id=$1 AND principal_id=$2 AND role_key='requester'",
      [f.scope.workspaceId, localPersonaIds["requester.alpha"]],
    );
  });
  release({ key: "P-TEST", name: "Оплата", purpose: "Проверка" });
  expect((await response).status).toBe(403);
  const rows = await f.source.query(
    "SELECT version,messages FROM project_registration_dialogues WHERE id=$1",
    [id],
  );
  expect(rows[0].version).toBe(1);
  expect(rows[0].messages).toHaveLength(1);
});
