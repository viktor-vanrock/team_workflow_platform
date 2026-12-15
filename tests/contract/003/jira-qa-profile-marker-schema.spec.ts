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

  it("requires an explicit label discriminator and service reporter without invalidating legacy fields", () => {
    const schema = JSON.parse(
      readFileSync(
        new URL(
          "../../../specs/003-jira-operational-authority/contracts/schemas/jira/qa-request-profile.v1.schema.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const validate = new Ajv2020().compile({
      ...schema,
      required: ["projectDiscriminatorFieldId", "effectMarkerFieldId"],
    });
    expect(
      validate({
        projectDiscriminatorFieldId: "customfield_123",
        effectMarkerFieldId: "customfield_456",
      }),
    ).toBe(true);
    const profile = {
      projectDiscriminatorStrategy: "LABEL",
      projectDiscriminatorFieldId: "labels",
      effectMarkerStrategy: "LABEL",
      effectMarkerFieldId: "labels",
      markerProjectKey: "RNDB2C",
      serviceReporter: "tuz_rndml_awp",
    };
    expect(validate(profile)).toBe(true);
    expect(validate({ ...profile, serviceReporter: undefined })).toBe(false);
    expect(validate({ ...profile, effectMarkerStrategy: "CUSTOM_FIELD" })).toBe(false);
    expect(validate({ ...profile, projectDiscriminatorFieldId: "customfield_123" })).toBe(false);
  });

  it("allows create-only exclusively for LABEL while retaining strict custom-field operations", () => {
    const schema = JSON.parse(
      readFileSync(
        new URL(
          "../../../specs/003-jira-operational-authority/contracts/schemas/jira/qa-request-profile.v2.schema.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const validate = new Ajv2020().compile({
      ...schema,
      required: [
        "projectDiscriminatorFieldId",
        "effectMarkerFieldId",
        "operations",
        "transitionMappings",
      ],
    });
    const label = {
      projectDiscriminatorStrategy: "LABEL",
      projectDiscriminatorFieldId: "labels",
      effectMarkerStrategy: "LABEL",
      effectMarkerFieldId: "labels",
      markerProjectKey: "RNDB2C",
      serviceReporter: "tuz_rndml_awp",
      operations: ["request.create"],
      transitionMappings: [],
    };
    expect(validate(label)).toBe(true);
    expect(validate({ ...label, operations: ["request.create", "request.read"] })).toBe(true);
    expect(validate({ ...label, operations: ["request.create", "request.transition"] })).toBe(
      false,
    );
    const custom = {
      projectDiscriminatorFieldId: "customfield_10000",
      effectMarkerFieldId: "customfield_10001",
      operations: ["request.create", "request.transition"],
      transitionMappings: [{ fromStatusId: "1", toNormalizedStatus: "DONE", transitionId: "11" }],
    };
    expect(validate(custom)).toBe(true);
    expect(validate({ ...custom, operations: ["request.create", "request.transition", "request.read"] })).toBe(false);
    expect(validate({ ...custom, operations: ["request.create"], transitionMappings: [] })).toBe(
      false,
    );
  });
});
