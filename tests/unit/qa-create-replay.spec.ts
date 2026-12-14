import { describe, expect, it } from "vitest";

import { qaCreateReplayPayload } from "../../apps/api/src/extensions/qa-create-replay.ts";

const candidate = {
  schemaVersion: 2 as const,
  sourceDraftId: "draft",
  workTypeKey: "qa.validation" as const,
  workTypeVersion: "1.0.0" as const,
  requestKind: "smoke" as const,
  summary: "Title",
  requestedNormalizedStatus: "NEW" as const,
  dataClassificationKey: "INTERNAL",
};

describe("QA create replay payload version", () => {
  it("compares legacy payloads using the legacy representation", () => {
    const legacy: { schemaVersion?: 2 } & Omit<typeof candidate, "schemaVersion"> = { ...candidate };
    delete legacy.schemaVersion;
    expect(qaCreateReplayPayload(legacy, candidate)).toEqual(legacy);
    expect(qaCreateReplayPayload(legacy, { ...candidate, summary: "Changed" })).not.toEqual(legacy);
  });

  it("compares v2 payloads without changing them", () => {
    expect(qaCreateReplayPayload(candidate, candidate)).toEqual(candidate);
    expect(qaCreateReplayPayload(candidate, { ...candidate, summary: "Changed" })).not.toEqual(candidate);
  });

  it("rejects unsupported versions", () => {
    expect(() => qaCreateReplayPayload({ schemaVersion: 3 }, candidate)).toThrow("QA_CREATE_PAYLOAD_VERSION_INVALID");
  });
});
