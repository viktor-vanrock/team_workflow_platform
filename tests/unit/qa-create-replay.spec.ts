import { describe, expect, it } from "vitest";

import { qaCreateReplayPayload } from "../../apps/api/src/extensions/qa-create-replay.ts";

const candidate = {
  schemaVersion: 2 as const,
  sourceDraftId: "draft",
  workTypeKey: "qa.validation" as const,
  workTypeVersion: "1.0.0" as const,
  requestKind: "smoke" as const,
  summary: "Title",
  author: "user",
  requestedNormalizedStatus: "NEW" as const,
  dataClassificationKey: "INTERNAL",
};

describe("QA create replay payload version", () => {
  it("compares legacy payloads using the legacy representation", () => {
    const { schemaVersion: _version, author: _author, ...legacy } = candidate;
    expect(_version).toBe(2);
    expect(_author).toBe("user");
    expect(qaCreateReplayPayload(legacy, candidate)).toEqual(legacy);
    expect(
      qaCreateReplayPayload(legacy, {
        ...candidate,
        author: "user",
        scope: "scope",
        businessImpact: "impact",
        awpRequestUrl: "https://awp.example/",
      }),
    ).toEqual(legacy);
    expect(qaCreateReplayPayload(legacy, { ...candidate, summary: "Changed" })).not.toEqual(legacy);
  });

  it("compares v2 payloads without changing them", () => {
    expect(qaCreateReplayPayload(candidate, candidate)).toEqual(candidate);
    expect(qaCreateReplayPayload(candidate, { ...candidate, summary: "Changed" })).not.toEqual(
      candidate,
    );
  });

  it("compares optional v2 fields and rejects an incomplete stored v2", () => {
    expect(qaCreateReplayPayload(candidate, { ...candidate, scope: "scope" })).not.toEqual(
      candidate,
    );
    const { author: _author, ...incomplete } = candidate;
    expect(_author).toBe("user");
    expect(() => qaCreateReplayPayload(incomplete, candidate)).toThrow(
      "QA_CREATE_PAYLOAD_VERSION_INVALID",
    );
  });

  it("rejects unsupported versions", () => {
    expect(() => qaCreateReplayPayload({ schemaVersion: 3 }, candidate)).toThrow(
      "QA_CREATE_PAYLOAD_VERSION_INVALID",
    );
  });
});
