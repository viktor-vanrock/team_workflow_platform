import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { reportCorporateStartupFailure, reportVaultFilesAtStartup } from "../../../apps/api/src/corporate-startup-diagnostics.ts";

describe("corporate startup diagnostics", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  it("prints only allowlisted database failure codes", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    vi.stubEnv("AWP_QA_WITHOUT_PROVIDERS_DEV", "true");
    reportCorporateStartupFailure("DEPLOYMENT", new Error("CORPORATE_QA_DEPLOYMENT_NOT_FOUND"));
    expect(log).toHaveBeenLastCalledWith("CORPORATE_QA_STARTUP_DIAGNOSTIC stage=DEPLOYMENT error=Error file=NONE status=NOT_CHECKED reason=CORPORATE_QA_DEPLOYMENT_NOT_FOUND");
    reportCorporateStartupFailure("DEPLOYMENT", new Error("postgres://secret-canary"));
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret-canary");
  });
  it("reports every injected file once before startup without exposing contents", () => {
    const directory = mkdtempSync(join(tmpdir(), "awp-vault-"));
    try {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      writeFileSync(join(directory, "qa_config"), '{"secret":"SECRET_CANARY"}');
      writeFileSync(join(directory, "account_inventory"), " ");
      writeFileSync(join(directory, "agent_config"), "<no value>");
      writeFileSync(join(directory, "signing_config"), "SECRET_CANARY");
      writeFileSync(join(directory, "database_url"), "SECRET_CANARY");
      vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "prod");
      reportVaultFilesAtStartup(directory);
      expect(log).not.toHaveBeenCalled();
      vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
      reportVaultFilesAtStartup(directory);
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        "CORPORATE_QA_VAULT_DIAGNOSTIC file=account_inventory status=EMPTY",
        "CORPORATE_QA_VAULT_DIAGNOSTIC file=agent_config status=NO_VALUE",
        "CORPORATE_QA_VAULT_DIAGNOSTIC file=database_url status=OK",
        "CORPORATE_QA_VAULT_DIAGNOSTIC file=qa_config status=OK",
        "CORPORATE_QA_VAULT_DIAGNOSTIC file=signing_config status=INVALID_JSON",
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET_CANARY");
      expect(JSON.stringify(log.mock.calls)).not.toContain(directory);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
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
