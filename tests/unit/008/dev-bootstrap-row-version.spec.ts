import { describe, expect, it } from "vitest";

import { parseDevBootstrapRowVersion } from "../../../tools/deploy/dev-bootstrap-row-version.mts";

describe("dev bootstrap PostgreSQL row versions", () => {
  it.each([
    ["1", 1],
    [1, 1],
    ["9007199254740991", Number.MAX_SAFE_INTEGER],
  ])("accepts %s as a safe integer", (value, expected) => {
    expect(parseDevBootstrapRowVersion(value, "NETWORK_DEADLINE_ROW_VERSION_INVALID")).toBe(
      expected,
    );
  });
  it.each([
    "",
    "1.0",
    "1e2",
    " 1",
    "1 ",
    "NaN",
    "9007199254740992",
    Number.MAX_SAFE_INTEGER + 1,
    1.5,
    null,
    undefined,
    true,
  ])("rejects invalid or unsafe values without disclosing them", (value) => {
    expect(() =>
      parseDevBootstrapRowVersion(value, "NETWORK_DEADLINE_ROW_VERSION_INVALID"),
      ).toThrow(/^NETWORK_DEADLINE_ROW_VERSION_INVALID$/u);
  });
});
