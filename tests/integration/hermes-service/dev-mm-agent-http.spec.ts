import { expect, it, vi } from "vitest";

import { createHermesServer } from "../../../apps/hermes/src/server.ts";

it("offers the agent model only on the authenticated dev classifier route", async () => {
  const model = vi.fn().mockResolvedValue({ answer: "2" });
  const server = createHermesServer({
    token: "a".repeat(32),
    port: 3020,
    mode: "deterministic",
    ready: () => true,
    devMmClassifierEnabled: true,
    devMmAgentModel: model,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("NO_ADDRESS");
    const url = `http://127.0.0.1:${address.port}/v1/dev/mm-classify`;
    const request = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "AGENT", messages: [{ role: "user", content: "1+1" }] }),
    };
    expect((await fetch(url, request)).status).toBe(401);
    expect(model).not.toHaveBeenCalled();
    const response = await fetch(url, {
      ...request,
      headers: { ...request.headers, authorization: `Bearer ${"a".repeat(32)}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ answer: "2" });
    expect(model).toHaveBeenCalledOnce();
    const invalid = await fetch(url, {
      ...request,
      headers: { ...request.headers, authorization: `Bearer ${"a".repeat(32)}` },
      body: JSON.stringify({
        mode: "AGENT",
        messages: [{ role: "tool", toolCallId: "x", content: "{}" }],
      }),
    });
    expect(invalid.status).toBe(503);
    expect(model).toHaveBeenCalledOnce();
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
