import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const plainTextFiles = new Set([
  "database_url",
  "identity_issuer",
  "identity_audience",
  "runtime_image_digest",
  "oidc_client_secret",
]);

export function reportVaultFilesAtStartup(directory = "/vault/secrets"): void {
  if (process.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev") return;
  let names: string[];
  try {
    names = readdirSync(directory).sort();
  } catch {
    console.error("CORPORATE_QA_VAULT_DIAGNOSTIC directory=UNREADABLE");
    return;
  }
  for (const name of names) {
    if (!/^[a-zA-Z0-9_.-]{1,128}$/u.test(name)) {
      console.error("CORPORATE_QA_VAULT_DIAGNOSTIC file=UNSAFE_NAME status=UNREADABLE");
      continue;
    }
    let status = "OK";
    try {
      const value = readFileSync(join(directory, name), "utf8").trim();
      if (!value) status = "EMPTY";
      else if (value === "<no value>") status = "NO_VALUE";
      else if (!plainTextFiles.has(name)) {
        try {
          JSON.parse(value);
        } catch {
          status = "INVALID_JSON";
        }
      }
    } catch {
      status = "UNREADABLE";
    }
    console.error(`CORPORATE_QA_VAULT_DIAGNOSTIC file=${name} status=${status}`);
  }
}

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

const safeDatabaseErrors = new Set([
  "CORPORATE_QA_DATABASE_URL_MISMATCH",
  "CORPORATE_QA_DEPLOYMENT_NOT_FOUND",
  "CORPORATE_QA_DEPLOYMENT_AMBIGUOUS",
  "CORPORATE_QA_DEPLOYMENT_HASH_MISMATCH",
  "CORPORATE_QA_DEPLOYMENT_SCOPE_MISMATCH",
  "CORPORATE_QA_IMAGE_DIGEST_INVALID",
  "CORPORATE_QA_DEV_BINDING_UNSUPPORTED",
  "CORPORATE_QA_DEV_SERVICE_IDENTITY_INVALID",
  "CORPORATE_QA_IDENTITY_CONFIGURATION_MISMATCH",
]);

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
  const reason = process.env.AWP_QA_WITHOUT_PROVIDERS_DEV === "true" &&
    error instanceof Error && safeDatabaseErrors.has(error.message)
    ? ` reason=${error.message}`
    : "";
  console.error(
    `CORPORATE_QA_STARTUP_DIAGNOSTIC stage=${safeStage} error=${name} file=${entry?.[0] ?? "NONE"} status=${fileStatus}${reason}`,
  );
}
