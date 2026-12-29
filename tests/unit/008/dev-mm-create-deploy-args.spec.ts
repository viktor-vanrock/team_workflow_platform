import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";

const script = "tools/deploy/dev-mm-create-args.sh";
const enabled = { AWP_DEV_MM_JIRA_CREATE_ENABLED: "true", AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true", AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" };

describe("dev Mattermost creation and assignment rollout flags", () => {
  it.each(["worker", "qa-api"])("forwards matching creation and assignment gates to %s", (component) => {
    for (const env of [{}, { AWP_DEV_MM_JIRA_CREATE_ENABLED: "false" }]) {
      const result = spawnSync("sh", [script, component], { env, encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe("--set-string configMap.config.AWP_DEV_MM_JIRA_CREATE_ENABLED=false --set-string configMap.config.AWP_DEV_MM_JIRA_ASSIGN_ENABLED=false");
    }
    const result = spawnSync("sh", [script, component], { env: enabled, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("--set-string configMap.config.AWP_DEV_MM_JIRA_CREATE_ENABLED=true --set-string configMap.config.AWP_DEV_HERMES_MM_AGENT_ENABLED=true --set-string configMap.config.AWP_DEV_MM_JIRA_ASSIGN_ENABLED=false");
    const assignment = spawnSync("sh", [script, component], { env: { ...enabled, AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true" }, encoding: "utf8" });
    expect(assignment.status).toBe(0);
    expect(assignment.stdout.trim()).toBe("--set-string configMap.config.AWP_DEV_MM_JIRA_CREATE_ENABLED=true --set-string configMap.config.AWP_DEV_HERMES_MM_AGENT_ENABLED=true --set-string configMap.config.AWP_DEV_MM_JIRA_ASSIGN_ENABLED=true");
  });

  it("rejects invalid flags, disabled prerequisites and unsupported components without producing Helm arguments", () => {
    for (const env of [
      { ...enabled, AWP_DEV_MM_JIRA_CREATE_ENABLED: "TRUE" },
      { ...enabled, AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "false" },
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "false" },
      { ...enabled, AWP_DEV_HERMES_MM_AGENT_ENABLED: "false" },
      { ...enabled, AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "TRUE" },
      { AWP_DEV_MM_JIRA_CREATE_ENABLED: "false", AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true" },
      { AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true" },
    ]) {
      const result = spawnSync("sh", [script, "worker"], { env, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
    }
    expect(spawnSync("sh", [script, "hermes"], { env: enabled }).status).toBe(1);
  });

  it("wires both dev jobs with dev-only rollout defaults, not production", () => {
    const ci = readFileSync(".deploy.yml", "utf8");
    expect(parseDocument(ci, { logLevel: "silent" }).errors).toEqual([]);
    expect(ci).toContain('create_args="$(sh tools/deploy/dev-mm-create-args.sh worker)" || exit 1; extra_args="$extra_args $create_args"');
    expect(ci).toContain('create_args="$(sh tools/deploy/dev-mm-create-args.sh qa-api)" || exit 1');
    expect(ci).toContain('- extra_args="$extra_args $create_args"');
    const dev = ci.slice(ci.indexOf(".deploy_dev:"), ci.indexOf(".deploy_prod:"));
    expect(dev).toContain('AWP_DEV_MM_JIRA_CREATE_ENABLED: "true"');
    expect(dev).toContain('AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true"');
    expect(ci.slice(ci.indexOf(".deploy_prod:"), ci.indexOf("diag_dev:"))).not.toContain("AWP_DEV_MM_JIRA_ASSIGN_ENABLED");
    expect(ci.slice(ci.indexOf("deploy_prod_hermes:"))).not.toContain(script);
  });
});
