import type { DataSource } from "typeorm";
import { expect, it, vi } from "vitest";

import { publishDevJiraProjectBinding } from "../../../tools/deploy/dev-jira-binding.mts";
import { devJiraConfigurationIds, devMmJiraCreateConfigurationIds } from "../../../tools/deploy/dev-jira-configuration.mts";

it("rejects cross-scenario bindings and non-dev environments before opening a transaction", async () => {
  const transaction = vi.fn();
  const source = { transaction } as unknown as DataSource;
  const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
  const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` as const });
  const qa = { connection: ref(devJiraConfigurationIds.connection), mapping: ref(devJiraConfigurationIds.mapping),
    profile: ref(devJiraConfigurationIds.profile) };
  const mm = { connection: qa.connection, mapping: ref(devMmJiraCreateConfigurationIds.mapping),
    profile: ref(devMmJiraCreateConfigurationIds.profile) };
  await expect(publishDevJiraProjectBinding(source, env, mm)).rejects.toThrow("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
  await expect(publishDevJiraProjectBinding(source, env, qa, { kind: "MATTERMOST_CREATE" }))
    .rejects.toThrow("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
  await expect(publishDevJiraProjectBinding(source, env, { ...mm, profile: qa.profile }, { kind: "MATTERMOST_CREATE" }))
    .rejects.toThrow("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
  await expect(publishDevJiraProjectBinding(source, { ...env, AWP_ENVIRONMENT: "PROD" }, mm, { kind: "MATTERMOST_CREATE" }))
    .rejects.toThrow("DEV_JIRA_BINDING_ENVIRONMENT_DENIED");
  expect(transaction).not.toHaveBeenCalled();
});
