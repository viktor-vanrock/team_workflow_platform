import { describe, expect, it } from "vitest";

import { parseCorporateAgentConfig } from "../../../apps/api/src/extensions/corporate-agent-config.ts";
import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import type { DeploymentPolicy } from "../../../packages/runtime-composition/src/pilot/deployment-config.ts";
import {
  buildDevQaConfigs,
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

const deployment = {
  workspaceId: devQaWorkspaceId,
  projectIds: [devQaProjectId],
  connectorBindings: [],
} as unknown as DeploymentPolicy;

describe("dev QA configuration builder", () => {
  it("uses the deployment hash and only the existing read permission", () => {
    const result = buildDevQaConfigs(deployment, "service-id");
    const previousAgentConfig = {
      schemaVersion: 1,
      deploymentPolicyHash: pilotContentHash(deployment),
      projects: [
        {
          workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
          projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
          servicePrincipalId: "service-id",
          serviceIdentity: {
            issuer: "urn:awp:bootstrap",
            subject: "dev-qa-agent",
            serviceKey: "dev-qa-agent",
          },
          actions: ["facts.read", "work-item.read"].map((action) => ({
            action,
            humanPermission: "work-item.read",
            servicePermission: "work-item.read",
          })),
        },
      ],
    };
    expect(result.agentConfig).toEqual(previousAgentConfig);
    expect(pilotContentHash(result.agentConfig)).toBe(pilotContentHash(previousAgentConfig));
    expect(result.deploymentPolicyHash).toBe(pilotContentHash(deployment));
    expect(result.qaConfig).toMatchObject({
      deploymentPolicyHash: result.deploymentPolicyHash,
      readinessPins: [],
      dodPins: [],
      defectPins: [],
      completionPins: [],
    });
    expect(result.agentConfig).toMatchObject({
      deploymentPolicyHash: result.deploymentPolicyHash,
      projects: [
        {
          servicePrincipalId: "service-id",
          actions: [
            { action: "facts.read", servicePermission: "work-item.read" },
            { action: "work-item.read", servicePermission: "work-item.read" },
          ],
        },
      ],
    });
  });

  it.each([
    { ...deployment, workspaceId: "other" },
    { ...deployment, projectIds: ["other"] },
    { ...deployment, projectIds: [devQaProjectId, "other"] },
    {
      ...deployment,
      connectorBindings: [
        {
          provider: "jira",
          ref: { id: "binding", version: 1, contentHash: `sha256:${"a".repeat(64)}` },
        },
      ],
    },
  ])("rejects a deployment outside the provider-free scope", (input) => {
    expect(() => buildDevQaConfigs(input as DeploymentPolicy, "service-id")).toThrow(
      "CORPORATE_QA_DEV_CONFIG_SCOPE_INVALID",
    );
  });

  it("requires exact published pins for the demo Jira binding", () => {
    const ref = (id: string) => ({
      id,
      version: 1,
      contentHash: `sha256:${"a".repeat(64)}` as const,
    });
    const bound = {
      ...deployment,
      connectorBindings: [{ provider: "jira", ref: ref("qa-jira-binding") }],
    } as DeploymentPolicy;
    const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
    expect(() => buildDevQaConfigs(bound, "service-id", env)).toThrow(
      "CORPORATE_QA_DEV_PINS_REQUIRED",
    );
    const pins = {
      bindingRef: ref("binding"),
      profileRef: ref("profile"),
      mappingRef: ref("mapping"),
      connectionRef: ref("connection"),
      contextRef: ref("context"),
      riskPolicyRef: ref("risk"),
      authorityScopeKey: "qa.demo",
      externalProjectId: "20803",
      externalIssueTypeId: "10000",
      maximumProjectionAgeMs: 30000,
    };
    const result = buildDevQaConfigs(bound, "service-id", env, pins);
    const withMattermost = { ...bound, connectorBindings: [...bound.connectorBindings,
      { provider: "mattermost", ref: ref("qa-mattermost-binding") }] } as DeploymentPolicy;
    expect(() => buildDevQaConfigs(withMattermost, "service-id", env, pins)).toThrow("CORPORATE_QA_DEV_CONFIG_SCOPE_INVALID");
    expect(buildDevQaConfigs(withMattermost, "service-id", { ...env, AWP_DEV_MATTERMOST_ENABLED: "true" }, pins).qaConfig.readinessPins[0]?.bindingRef).toEqual(pins.bindingRef);
    const withCreate = { ...withMattermost, connectorBindings: [...withMattermost.connectorBindings,
      { provider: "jira", ref: ref("mm-jira-create-binding") }] } as DeploymentPolicy;
    const createEnv = { ...env, AWP_DEV_MATTERMOST_ENABLED: "true", AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
    expect(buildDevQaConfigs(withCreate, "service-id", createEnv, pins).qaConfig.readinessPins[0]?.bindingRef).toEqual(pins.bindingRef);
    expect(() => buildDevQaConfigs(withCreate, "service-id", { ...createEnv, AWP_DEV_MM_JIRA_CREATE_ENABLED: "false" }, pins))
      .toThrow("CORPORATE_QA_DEV_CONFIG_SCOPE_INVALID");
    expect(result.qaConfig.readinessPins[0]).toMatchObject({
      bindingRef: pins.bindingRef,
      profileRef: pins.profileRef,
      contextRef: pins.contextRef,
    });
    expect(result.qaConfig.defectPins[0]?.requestAuthority.mappingRef).toEqual(pins.mappingRef);
    expect(result.qaConfig.dodPins[0]?.riskPolicyRef).toEqual(pins.riskPolicyRef);
    expect(result.qaConfig.completionPins[0]?.mappingRef).toEqual(pins.mappingRef);
    expect(() =>
      buildDevQaConfigs(bound, "service-id", env, { ...pins, externalProjectId: "other" }),
    ).toThrow("CORPORATE_QA_DEV_PINS_INVALID");
    expect(() => buildDevQaConfigs(deployment, "service-id", env, pins)).toThrow(
      "CORPORATE_QA_DEV_PINS_REQUIRED",
    );
  });

  it("rejects an agent config with a different deployment hash", () => {
    const result = buildDevQaConfigs(deployment, "service-id");
    const environment = { profile: "non-local", environmentScope: "NON_PROD", deployment } as never;
    expect(() => parseCorporateAgentConfig(result.agentConfig, environment)).not.toThrow();
    expect(() =>
      parseCorporateAgentConfig(
        { ...result.agentConfig, deploymentPolicyHash: `sha256:${"b".repeat(64)}` },
        environment,
      ),
    ).toThrow("CORPORATE_AGENT_CONFIG_INVALID");
  });
});
