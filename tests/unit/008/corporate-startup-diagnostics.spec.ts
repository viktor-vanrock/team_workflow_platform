import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { reportCorporateStartupFailure } from "../../../apps/api/src/corporate-startup-diagnostics.ts";

describe("corporate startup diagnostics", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  it("is dev-only and reports fixed file classifications without secret contents or error messages", () => {
    const directory = mkdtempSync(join(tmpdir(), "awp-diagnostic-"));
    try {
      const path = join(directory, "private");
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.stubEnv("AWP_CORPORATE_QA_CONFIG_PATH", path);
      vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "production");
      reportCorporateStartupFailure("QA_CONFIG", new Error("SECRET_CANARY"));
      expect(log).not.toHaveBeenCalled();
      vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
      for (const [content, status] of [
        ["", "EMPTY"],
        ["SECRET_CANARY", "INVALID_JSON"],
        ['{"secret":"SECRET_CANARY"}', "VALID_JSON_OR_VALIDATION_FAILED"],
      ]) {
        writeFileSync(path, content!);
        reportCorporateStartupFailure("QA_CONFIG", new Error("SECRET_CANARY"));
        expect(log).toHaveBeenLastCalledWith(
          `CORPORATE_QA_STARTUP_DIAGNOSTIC stage=QA_CONFIG error=Error file=AWP_CORPORATE_QA_CONFIG_PATH status=${status}`,
        );
      }
      expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET_CANARY");
      expect(JSON.stringify(log.mock.calls)).not.toContain(path);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
