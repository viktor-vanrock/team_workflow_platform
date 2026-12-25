import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const worker = readFileSync("envs/dev/worker.yaml", "utf8");
const ci = readFileSync(".deploy.yml", "utf8");

describe("dev worker deployment configuration", () => {
  it("defaults all three capabilities on only for dev deployment jobs", () => {
    const devDefaults = ci.split(".deploy_dev:")[1]?.split(".deploy_prod:")[0];
    const prodDefaults = ci.split(".deploy_prod:")[1]?.split("diag_dev:")[0];
    for (const flag of [
      "AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED",
      "AWP_DEV_HERMES_MM_CHAT_ENABLED",
      "AWP_DEV_JIRA_STATUS_REFRESH_ENABLED",
    ]) {
      expect(devDefaults).toContain(`${flag}: "true"`);
      expect(prodDefaults).not.toContain(flag);
    }
  });
  it("keeps Jira status refresh opt-in and confined to the dev worker", () => {
    const flag = "AWP_DEV_JIRA_STATUS_REFRESH_ENABLED";
    const values = parse(worker) as { configMap: { config: Record<string, string> } };
    expect(values.configMap.config[flag]).toBeUndefined();
    expect(ci.split("deploy_dev_worker:")[1]?.split("deploy_dev_qa_api:")[0]).toContain(`configMap.config.${flag}=true`);
    expect(ci.split("deploy_dev_hermes:")[1]?.split("deploy_dev_worker:")[0]).not.toContain(flag);
    expect(ci.split("deploy_dev_qa_api:")[1]?.split("deploy_prod_hermes:")[0]).not.toContain(flag);
  });
  it("keeps general chat opt-in across the dev releases and bootstrap", () => {
    const flag = "AWP_DEV_HERMES_MM_CHAT_ENABLED";
    for (const path of ["envs/dev/qa-api.yaml", "envs/dev/worker.yaml", "envs/dev/hermes.yaml"]) {
      const values = parse(readFileSync(path, "utf8")) as { configMap: { config: Record<string, string> } };
      expect(values.configMap.config[flag]).toBeUndefined();
    }
    for (const [section, end] of [
      ["deploy_dev_hermes:", "deploy_dev_workspace:"],
      ["deploy_dev_worker:", "deploy_dev_qa_api:"],
      ["deploy_dev_qa_api:", "deploy_prod_hermes:"],
    ]) {
      expect(ci.split(section!)[1]?.split(end!)[0]).toContain(`configMap.config.${flag}=true`);
    }
    expect(readFileSync("tools/deploy/qa-api-dev-runtime-bootstrap.job.tpl", "utf8")).toContain(`- name: ${flag}`);
  });
  it("injects only the database value and enables DB config under the dev flags", () => {
    const values = parse(worker) as {
      replicaCount: number;
      podAnnotations: Record<string, string>;
      configMap: { config: Record<string, string> };
      image: { command: string[] };
    };
    expect(values.replicaCount).toBe(1);
    expect(values.configMap.config).toMatchObject({
      AWP_ENVIRONMENT: "NON_PROD",
      AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_DEV_WORKER_CONFIG_SOURCE: "DB",
    });
    expect(
      Object.keys(values.podAnnotations).filter((key) => key.includes("agent-inject-secret-")),
    ).toEqual(["vault.hashicorp.com/agent-inject-secret-database_url"]);
    expect(worker).not.toMatch(
      /AWP_DEPLOYMENT_CONFIG|RUNTIME_BOOTSTRAP_CONFIG|CORPORATE_VAULT_CONFIG|WORKSPACE_CONFIG|AWP_IDENTITY_ISSUER|AWP_IDENTITY_AUDIENCE/u,
    );
    expect(values.image.command.join(" ")).toContain("/vault/secrets/database_url");
  });
  it("requires the qa-api job and uses the build digest without a worker publication hook", () => {
    const section = ci.split("deploy_dev_worker:")[1]?.split("deploy_dev_qa_api:")[0];
    expect(section).toBeDefined();
    expect(section).toContain("deploy_dev_qa_api");
    expect(section).toContain(`AWP_RUNTIME_IMAGE_DIGEST=\${IMAGE_DIGEST}`);
    expect(section).not.toContain("dev-runtime-bootstrap.job.tpl");
  });
  it("enables the Hermes agent for the dev worker deployment only", () => {
    const flag = "AWP_DEV_HERMES_MM_AGENT_ENABLED";
    const section = ci.split("deploy_dev_worker:")[1]?.split("deploy_dev_qa_api:")[0];
    expect(section).toContain(`${flag}: "true"`);
    expect(section).toContain(`configMap.config.${flag}=true`);
    expect(section).toContain(`\${AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED:-false}`);
    expect(ci.split("deploy_prod_hermes:")[1]).not.toContain(flag);
    const values = parse(worker) as { configMap: { config: Record<string, string> } };
    expect(values.configMap.config[flag]).toBeUndefined();
  });
  it("passes SSO and Vault CIDRs from values to the qa-api bootstrap job", () => {
    const values = parse(readFileSync("envs/dev/qa-api.yaml", "utf8")) as {
      qaApiBootstrapVaultCidrs: string;
      qaApiBootstrapPodAnnotations: Record<string, string>;
      configMap: { config: Record<string, string> };
    };
    const template = readFileSync("tools/deploy/qa-api-dev-runtime-bootstrap.job.tpl", "utf8");
    expect(values.qaApiBootstrapVaultCidrs).toBeTruthy();
    expect(values.configMap.config.AWP_DEV_BOOTSTRAP_SSO_CIDRS).toBeTruthy();
    expect(template).toContain(".Values.configMap.config.AWP_DEV_BOOTSTRAP_SSO_CIDRS");
    expect(template).toContain(".Values.qaApiBootstrapVaultCidrs");
    expect(Object.keys(values.qaApiBootstrapPodAnnotations).join(" ")).not.toContain("sso_cidrs");
  });
  it("passes the Mattermost flag independently of the DM probe", () => {
    const values = parse(readFileSync("envs/dev/qa-api.yaml", "utf8")) as {
      configMap: { config: Record<string, string> };
    };
    const template = readFileSync("tools/deploy/qa-api-dev-runtime-bootstrap.job.tpl", "utf8");
    const mattermost = template.indexOf("- name: AWP_DEV_MATTERMOST_ENABLED");
    const probeCondition = template.indexOf(
      '{{- if eq (default "" .Values.configMap.config.AWP_DEV_HERMES_MM_DM_PROBE_ENABLED) "true" }}',
    );
    expect(values.configMap.config.AWP_DEV_MATTERMOST_ENABLED).toBe("true");
    expect(mattermost).toBeGreaterThanOrEqual(0);
    expect(probeCondition).toBeGreaterThan(mattermost);
    expect(template.slice(mattermost, probeCondition)).toContain(
      ".Values.configMap.config.AWP_DEV_MATTERMOST_ENABLED | quote",
    );
    expect(ci).toContain("VALUES_PATH: envs/dev/qa-api.yaml");
  });
  it("passes the polling flag to the hook only when explicitly enabled", () => {
    const template = readFileSync("tools/deploy/qa-api-dev-runtime-bootstrap.job.tpl", "utf8");
    expect(template).toContain(
      '{{- if eq (default "" .Values.configMap.config.AWP_DEV_HERMES_MM_POLLING_ENABLED) "true" }}',
    );
    expect(template).toContain("- name: AWP_DEV_HERMES_MM_POLLING_ENABLED");
    for (const path of ["envs/dev/qa-api.yaml", "envs/dev/worker.yaml"]) {
      const values = parse(readFileSync(path, "utf8")) as { configMap: { config: Record<string, string> } };
      expect(values.configMap.config.AWP_DEV_HERMES_MM_POLLING_ENABLED).toBe("true");
    }
  });
  it("keeps Hermes classifier opt-in across all three dev releases and bootstrap", () => {
    const flag = "AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED";
    for (const path of ["envs/dev/qa-api.yaml", "envs/dev/worker.yaml", "envs/dev/hermes.yaml"]) {
      const values = parse(readFileSync(path, "utf8")) as { configMap: { config: Record<string, string> } };
      expect(values.configMap.config[flag]).toBeUndefined();
    }
    for (const [section, end, expected] of [
      ["deploy_dev_hermes:", "deploy_dev_workspace:", "envs/dev/hermes-mm-classifier.yaml"],
      ["deploy_dev_worker:", "deploy_dev_qa_api:", "envs/dev/worker-hermes-classifier.yaml"],
      ["deploy_dev_qa_api:", "deploy_prod_hermes:", `configMap.config.${flag}=true`],
    ]) {
      const body = ci.split(section!)[1]?.split(end!)[0];
      expect(body).toContain(`\${${flag}:-false}`);
      expect(body).toContain(expected);
    }
    const template = readFileSync("tools/deploy/qa-api-dev-runtime-bootstrap.job.tpl", "utf8");
    expect(template).toContain(`{{- if eq (default "" .Values.configMap.config.${flag}) "true" }}`);
    expect(template).toContain(`- name: ${flag}`);
  });
  it("enables dev self-binding in both workspace and worker", () => {
    for (const path of ["envs/dev/workspace.yaml", "envs/dev/worker.yaml"]) {
      const values = parse(readFileSync(path, "utf8")) as { configMap: { config: Record<string, string> } };
      expect(values.configMap.config).toMatchObject({
        AWP_ENVIRONMENT: "NON_PROD",
        AWP_SUPERADMIN_ENVIRONMENT: "dev",
        AWP_DEV_MATTERMOST_ENABLED: "true",
        AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
        AWP_DEV_HERMES_MM_BINDING_ENABLED: "true",
      });
    }
  });
});
