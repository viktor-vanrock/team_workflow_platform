import { describe, expect, it, vi } from "vitest";

import {
  corporateQaRoutes,
  saveCorporateReturn,
  takeCorporateReturn,
} from "../../../apps/web/src/workspace/corporate-qa-navigation.ts";

function storage(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
}
describe("corporate route return", () => {
  it.each([...corporateQaRoutes.map((r) => r.path), "/projects/hermes"])(
    "restores %s once for login and step-up",
    (path) => {
      const state = storage();
      saveCorporateReturn(state, path, "?project=p&bad=https://evil", "user");
      expect(takeCorporateReturn(state, "user")).toBe(`${path}?project=p`);
      expect(takeCorporateReturn(state, "user")).toBeUndefined();
      saveCorporateReturn(state, path, "", "user");
      expect(takeCorporateReturn(state, "other")).toBeUndefined();
    },
  );
  it("rejects expired and unapproved returns", () => {
    const state = storage();
    vi.useFakeTimers();
    try {
      saveCorporateReturn(state, "/qa/new", "");
      vi.advanceTimersByTime(600_001);
      expect(takeCorporateReturn(state, "user")).toBeUndefined();
      saveCorporateReturn(state, "//evil", "");
      expect(takeCorporateReturn(state, "user")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
