import type { EntityManager } from "typeorm";
import { expect, it, vi } from "vitest";

import type { DeploymentPolicy } from "../../../packages/runtime-composition/src/pilot/deployment-config.ts";
import { suspendDevMmCreateBinding } from "../../../tools/deploy/dev-mm-create-suspension.mts";

it("rejects suspension outside the fixed disabled dev bootstrap and a transaction", async () => {
  const query = vi.fn();
  const deployment = {
    workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c", projectIds: ["014a1180-bd9d-4904-9b77-91e917967aaa"],
    connectorBindings: ["qa-jira-binding", "mm-jira-create-binding", "qa-mattermost-binding"].map((id) => ({
      provider: id === "qa-mattermost-binding" ? "mattermost" : "jira", ref: { id, version: 1 },
    })),
  } as unknown as DeploymentPolicy;
  const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
    AWP_DEV_MATTERMOST_ENABLED: "true" };
  const manager = { query, queryRunner: { isTransactionActive: true } } as unknown as EntityManager;
  for (const override of [{ AWP_ENVIRONMENT: "PROD" }, { AWP_SUPERADMIN_ENVIRONMENT: "prod" },
    { AWP_DEV_MATTERMOST_ENABLED: "false" }, { AWP_QA_WITHOUT_PROVIDERS_DEV: "false" },
    { AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" }]) {
    await expect(suspendDevMmCreateBinding({ manager, deployment, env: { ...env, ...override }, actorId: "unused" }))
      .rejects.toThrow("DEV_MM_CREATE_SUSPENSION_CONFLICT");
  }
  await expect(suspendDevMmCreateBinding({ manager: { query } as unknown as EntityManager,
    deployment, env, actorId: "unused" })).rejects.toThrow("DEV_MM_CREATE_SUSPENSION_CONFLICT");
  await expect(suspendDevMmCreateBinding({ manager, deployment: { ...deployment, projectIds: ["another-project"] },
    env, actorId: "unused" })).rejects.toThrow("DEV_MM_CREATE_SUSPENSION_CONFLICT");
  expect(query).not.toHaveBeenCalled();
});
