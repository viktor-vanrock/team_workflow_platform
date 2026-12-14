import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Ajv } from "ajv/dist/ajv.js";
import { expect, it } from "vitest";
import { parse } from "yaml";

import { pilotContentHash } from "../../../packages/platform-core/src/pilot/model.ts";
import { loadHermesServiceConfig } from "../../../packages/runtime-composition/src/hermes/service-config.ts";

const schema = {
  type: "object",
  additionalProperties: false,
  required: [
    "mode",
    "endpoint",
    "model",
    "tokenFile",
    "modelTimeoutMs",
    "retryWithoutOptionalFieldsOn400",
    "network",
  ],
  properties: {
    mode: { const: "openai-compatible" },
    endpoint: { const: "https://llm-router-dev.apps.advosd.sberdevices.ru/v1/chat/completions" },
    model: { const: "ihub/deepseek-v4.1-flash" },
    tokenFile: { const: "/vault/secrets/model_token" },
    modelTimeoutMs: { type: "integer", minimum: 1, maximum: 20000 },
    retryWithoutOptionalFieldsOn400: { type: "boolean" },
    network: {
      type: "object",
      additionalProperties: false,
      required: [
        "ref",
        "mode",
        "validUntil",
        "deadlineMs",
        "maximumRequestBytes",
        "maximumResponseBytes",
        "endpoints",
      ],
      properties: {
        ref: {
          type: "object",
          additionalProperties: false,
          required: ["id", "version", "contentHash"],
          properties: {
            id: { const: "hermes-model-network" },
            version: { type: "integer", minimum: 1 },
            contentHash: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
          },
        },
        mode: { const: "CORPORATE" },
        validUntil: {
          type: "string",
          pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$",
        },
        deadlineMs: { type: "integer", minimum: 1, maximum: 18000 },
        maximumRequestBytes: { type: "integer", minimum: 1, maximum: 16384 },
        maximumResponseBytes: { type: "integer", minimum: 1, maximum: 32768 },
        endpoints: {
          type: "array",
          minItems: 1,
          maxItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["origin", "addressRanges", "routes"],
            properties: {
              origin: { const: "https://llm-router-dev.apps.advosd.sberdevices.ru" },
              addressRanges: {
                type: "array",
                minItems: 1,
                maxItems: 1,
                items: { const: "172.18.10.230/32" },
              },
              routes: {
                type: "array",
                minItems: 1,
                maxItems: 1,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["path", "match", "methods", "queryKeys"],
                  properties: {
                    path: { const: "/v1/chat/completions" },
                    match: { const: "EXACT" },
                    methods: { type: "array", minItems: 1, maxItems: 1, items: { const: "POST" } },
                    queryKeys: { type: "array", maxItems: 0 },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
} as const;

const validateSchema = new Ajv({ strict: false }).compile(schema);

function validateConfig(value: unknown): void {
  if (!validateSchema(value)) throw new Error("HERMES_DEV_CONFIG_SCHEMA_INVALID");
  const config = value as { network: { ref: { contentHash: string }; [key: string]: unknown } };
  const { ref, ...network } = config.network;
  if (pilotContentHash(network) !== ref.contentHash)
    throw new Error("HERMES_DEV_NETWORK_HASH_INVALID");
  const directory = mkdtempSync(join(tmpdir(), "hermes-dev-config-"));
  try {
    const tokenPath = join(directory, "token");
    const configPath = join(directory, "config.json");
    writeFileSync(tokenPath, "test-token-with-at-least-32-characters");
    writeFileSync(configPath, JSON.stringify({ ...(value as object), tokenFile: tokenPath }));
    loadHermesServiceConfig({
      AWP_HERMES_TOKEN_PATH: tokenPath,
      AWP_HERMES_CONFIG_PATH: configPath,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it("validates the checked-in Hermes CONFIG and rejects an incorrect network hash or secrets", () => {
  const values = parse(readFileSync("envs/hermes-advosd-dev.yaml", "utf8")) as {
    hermesConfig: string;
  };
  const config = JSON.parse(values.hermesConfig) as { network: { ref: { contentHash: string } } };
  expect(() => validateConfig(config)).not.toThrow();
  expect(() => validateConfig({ ...config, apiKey: "not-allowed" })).toThrow(
    "HERMES_DEV_CONFIG_SCHEMA_INVALID",
  );
  expect(() =>
    validateConfig({
      ...config,
      network: {
        ...config.network,
        ref: { ...config.network.ref, contentHash: `sha256:${"0".repeat(64)}` },
      },
    }),
  ).toThrow("HERMES_DEV_NETWORK_HASH_INVALID");
  const checksum = execFileSync(
    "sh",
    ["tools/deploy/hermes-config-checksum.sh", "envs/hermes-advosd-dev.yaml"],
    { encoding: "utf8" },
  ).trim();
  expect(checksum).toBe(createHash("sha256").update(values.hermesConfig).digest("hex"));
});
