import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, expect, it } from "vitest";

import { loadHermesServiceConfig } from "../../../packages/runtime-composition/src/hermes/service-config.ts";

const directory = mkdtempSync(join(tmpdir(), "hermes-config-test-"));
const tokenFile = join(directory, "token");
const configFile = join(directory, "config.json");
writeFileSync(tokenFile, "test-token-with-at-least-32-characters");
afterEach(() => rmSync(configFile, { force: true }));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function load(overrides: Record<string, unknown> = {}, networkDeadlineMs = 2000) {
  writeFileSync(
    configFile,
    JSON.stringify({
      mode: "openai-compatible",
      endpoint: "https://model.invalid/v1/chat/completions",
      model: "fixture",
      tokenFile,
      network: {
        ref: { id: "model-network", version: 1, contentHash: `sha256:${"a".repeat(64)}` },
        mode: "CORPORATE",
        validUntil: new Date(Date.now() + 60000).toISOString(),
        deadlineMs: networkDeadlineMs,
        maximumRequestBytes: 16384,
        maximumResponseBytes: 32768,
        endpoints: [
          {
            origin: "https://model.invalid",
            addressRanges: ["172.18.10.230/32"],
            routes: [
              { path: "/v1/chat/completions", match: "EXACT", methods: ["POST"], queryKeys: [] },
            ],
          },
        ],
      },
      ...overrides,
    }),
  );
  return loadHermesServiceConfig({
    AWP_HERMES_TOKEN_PATH: tokenFile,
    AWP_HERMES_CONFIG_PATH: configFile,
  });
}

it("starts with the legacy config and defaults to the two-second model deadline", () => {
  expect(load()).toMatchObject({ mode: "openai-compatible", modelTimeoutMs: 2000 });
});

it("accepts the bounded model deadline and rejects invalid options", () => {
  expect(
    load({ modelTimeoutMs: 20000, retryWithoutOptionalFieldsOn400: true }).modelTimeoutMs,
  ).toBe(20000);
  expect(load({}, 18000).mode).toBe("openai-compatible");
  expect(() => load({}, 18001)).toThrow("HERMES_CONFIGURATION_INVALID");
  for (const options of [
    { modelTimeoutMs: 0 },
    { modelTimeoutMs: 20001 },
    { modelTimeoutMs: null },
    { modelTimeoutMs: "2000" },
    { retryWithoutOptionalFieldsOn400: "true" },
  ])
    expect(() => load(options)).toThrow("HERMES_CONFIGURATION_INVALID");
});
