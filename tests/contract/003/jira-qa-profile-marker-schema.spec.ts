import { readFileSync } from "node:fs";

import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

describe("Jira QA profile marker schema", () => {
  it("keeps custom fields and requires an explicit project key for label markers", () => {
    const schema = JSON.parse(
      readFileSync(
        new URL(
          "../../../specs/003-jira-operational-authority/contracts/schemas/jira/qa-request-profile.v1.schema.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const validate = new Ajv2020().compile({ ...schema, required: ["effectMarkerFieldId"] });
    expect(validate({ effectMarkerFieldId: "customfield_123" })).toBe(true);
    expect(
      validate({ effectMarkerFieldId: "customfield_123", effectMarkerStrategy: "CUSTOM_FIELD" }),
    ).toBe(true);
    expect(
      validate({
        effectMarkerFieldId: "labels",
        effectMarkerStrategy: "LABEL",
        markerProjectKey: "RNDB2C",
      }),
    ).toBe(true);
    for (const value of [
      { effectMarkerFieldId: "labels" },
      { effectMarkerFieldId: "labels", effectMarkerStrategy: "LABEL" },
      {
        effectMarkerFieldId: "customfield_123",
        effectMarkerStrategy: "LABEL",
        markerProjectKey: "RNDB2C",
      },
      { effectMarkerFieldId: "labels", effectMarkerStrategy: "LABEL", markerProjectKey: "RN DB2C" },
      { effectMarkerFieldId: "customfield_123", markerProjectKey: "RNDB2C" },
    ])
      expect(validate(value)).toBe(false);
  });
});
