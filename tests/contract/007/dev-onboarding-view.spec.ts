import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import { designContractRegistry } from "../../../packages/platform-contracts/src/index.ts";

it("accepts the demo binding rowVersion only in the new response schema", () => {
  const original = JSON.parse(
    readFileSync(
      "specs/007-project-onboarding-evidence-security/contracts/examples/positive/manual-onboarding-package.json",
      "utf8",
    ),
  ) as Record<string, unknown>;
  const demo = { ...original, bindingRef: { ...(original.bindingRef as object), rowVersion: 3 } };
  expect(() =>
    designContractRegistry.validateById("urn:awp:schemas:007:project-onboarding-dev-view:v1", demo),
  ).not.toThrow();
  expect(() =>
    designContractRegistry.validateById("urn:awp:schemas:007:project-onboarding-package:v1", demo),
  ).toThrow();
  expect(() =>
    designContractRegistry.validateById(
      "urn:awp:schemas:007:project-onboarding-dev-view:v1",
      original,
    ),
  ).toThrow();
});
