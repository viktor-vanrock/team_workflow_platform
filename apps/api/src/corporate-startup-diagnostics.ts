import { readFileSync } from "node:fs";

const files: Readonly<Record<string, readonly [string, boolean]>> = {
  WORKSPACE_CONFIG: ["AWP_WORKSPACE_CONFIG_PATH", true],
  DATABASE_CONFIG: ["AWP_WORKSPACE_DATABASE_URL_FILE", false],
  SESSION_CONFIG: ["AWP_SESSION_KEYS_PATH", true],
  VAULT_CONFIG: ["AWP_CORPORATE_VAULT_CONFIG_PATH", true],
  SIGNING_CONFIG: ["AWP_CORPORATE_SIGNING_CONFIG_PATH", true],
  AGENT_CONFIG: ["AWP_CORPORATE_AGENT_CONFIG_PATH", true],
  REPORT_LOCATORS: ["AWP_CORPORATE_REPORT_LOCATORS_PATH", true],
  REPORT_POLICY: ["AWP_CORPORATE_REPORT_POLICY_PATH", true],
  QA_CONFIG: ["AWP_CORPORATE_QA_CONFIG_PATH", true],
};

/** Log only fixed identifiers and bounded classifications, never exception text or file contents. */
export function reportCorporateStartupFailure(stage: string, error: unknown): void {
  if (process.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev") return;
  const name =
    error instanceof SyntaxError
      ? "SyntaxError"
      : error instanceof TypeError
        ? "TypeError"
        : "Error";
  const entry = files[stage];
  let fileStatus = "NOT_CHECKED";
  if (stage === "ENVIRONMENT") {
    const deployment = process.env.AWP_DEPLOYMENT_CONFIG;
    if (!deployment?.trim()) fileStatus = "DEPLOYMENT_CONFIG_EMPTY_OR_UNSET";
    else {
      try {
        JSON.parse(deployment);
        fileStatus = "DEPLOYMENT_CONFIG_VALID_JSON_OR_VALIDATION_FAILED";
      } catch {
        fileStatus = "DEPLOYMENT_CONFIG_INVALID_JSON";
      }
    }
  }
  if (entry) {
    const path = process.env[entry[0]];
    if (!path) fileStatus = "PATH_UNSET";
    else {
      try {
        const data = readFileSync(path);
        if (!data.length || !data.toString("utf8").trim()) fileStatus = "EMPTY";
        else if (entry[1]) {
          try {
            JSON.parse(data.toString("utf8"));
            fileStatus = "VALID_JSON_OR_VALIDATION_FAILED";
          } catch {
            fileStatus = "INVALID_JSON";
          }
        } else fileStatus = "PRESENT_OR_VALIDATION_FAILED";
      } catch {
        fileStatus = "UNREADABLE";
      }
    }
  }
  const safeStage = /^[A-Z_]{1,48}$/u.test(stage) ? stage : "UNKNOWN";
  console.error(
    `CORPORATE_QA_STARTUP_DIAGNOSTIC stage=${safeStage} error=${name} file=${entry?.[0] ?? "NONE"} status=${fileStatus}`,
  );
}
