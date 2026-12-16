import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const worker = readFileSync("envs/worker-advosd-dev.yaml", "utf8");
const ci = readFileSync(".deploy.yml", "utf8");

describe("dev worker deployment configuration", () => {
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
});
