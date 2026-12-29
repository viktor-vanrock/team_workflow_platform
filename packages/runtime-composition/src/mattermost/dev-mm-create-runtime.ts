import { isDeepStrictEqual } from "node:util";

import type { DataSource, EntityManager } from "typeorm";

import { assertExactRevisionRef, type ExactRevisionRef } from "@awp/platform-core";

import { loadDevMmCreatePublishedTarget } from "../jira/dev-mm-create-published-target.ts";
import { createDevMmCreateUserHttp } from "../jira/dev-mm-create-user-http.ts";
import { type DeploymentPolicy,devMmCreateBindingsAllowed } from "../pilot/deployment-config.ts";
import { devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { findDevMmCreateAssignees, resolveDevMmCreateAssignee } from "./dev-mm-create-assignee.ts";
import { resolveDevMmCreateAssigneeWithOidc } from "./dev-mm-create-assignee-resolver.ts";
import { createDevMmCreateProposalSkill } from "./dev-mm-create-proposal-skill.ts";
import { revalidateDevMmCreateDraft } from "./dev-mm-create-revalidate.ts";
import { createDevMmCreateRuntimeSkills } from "./dev-mm-create-runtime-skills.ts";
import { currentDevMmPollCreateAuthority } from "./dev-mm-poll-read-authority.ts";

export function createDevMmCreateRuntime(input: {
  source: DataSource;
  env: NodeJS.ProcessEnv;
  deployment: DeploymentPolicy;
  authorId: string;
  principalId: string;
  connectionId: string;
  providerNamespace: string;
  identityIssuer?: string;
  profileRef: ExactRevisionRef;
  mappingRef: ExactRevisionRef;
  endpoint: string;
  transport: typeof fetch;
  renew: () => Promise<void>;
}) {
  if (!input.source.isInitialized || !devMmCreateBindingsAllowed(input.deployment, input.env) ||
    !/^[a-z0-9]{26}$/u.test(input.authorId) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.principalId) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.connectionId) ||
    !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(input.providerNamespace) ||
    input.endpoint !== "https://tasks.sberdevices.ru" || typeof input.transport !== "function" ||
    typeof input.renew !== "function") throw new Error("DEV_MM_CREATE_RUNTIME_CONFIG_INVALID");
  [input.profileRef, input.mappingRef].forEach(assertExactRevisionRef);
  if (input.profileRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149106" || input.profileRef.version !== 1 ||
    input.mappingRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149105" || input.mappingRef.version !== 1)
    throw new Error("DEV_MM_CREATE_RUNTIME_CONFIG_INVALID");
  const authorizeIn = async (manager: EntityManager) => {
    const authority = await currentDevMmPollCreateAuthority(manager, input.env, input.authorId, ["INTERNAL"]);
    return authority.state === "ALLOWED" && authority.principalId === input.principalId;
  };
  const authorize = async () => {
    await input.renew();
    return await input.source.transaction(authorizeIn);
  };
  const published = async () => await loadDevMmCreatePublishedTarget({ source: input.source,
    workspaceId: devQaWorkspaceId, profileRef: input.profileRef, mappingRef: input.mappingRef });
  const target = async () => {
    if (!(await authorize())) throw new Error("DEV_MM_CREATE_ACCESS_DENIED");
    const before = await published();
    if (!(await authorize())) throw new Error("DEV_MM_CREATE_ACCESS_DENIED");
    const after = await published();
    if (!isDeepStrictEqual(before, after)) throw new Error("DEV_MM_CREATE_TARGET_CHANGED");
    return { ...after, priorities: [] };
  };
  const findAssignees = async (query: string) => await input.source.transaction(async (manager) =>
    await findDevMmCreateAssignees({ manager, workspaceId: devQaWorkspaceId, connectionId: input.connectionId,
      providerNamespace: input.providerNamespace, query, authorize: async () => await authorizeIn(manager) }));
  const jiraUserIsActive = createDevMmCreateUserHttp({ endpoint: input.endpoint, transport: input.transport });
  const resolveAssignee = async (principalId: string) => await input.source.transaction(async (manager) => {
    const params = { manager, workspaceId: devQaWorkspaceId, connectionId: input.connectionId,
      providerNamespace: input.providerNamespace, principalId, authorize: async () => await authorizeIn(manager) };
    return input.identityIssuer ? await resolveDevMmCreateAssigneeWithOidc({ ...params,
      issuer: input.identityIssuer, jiraUserIsActive }) : await resolveDevMmCreateAssignee(params);
  });
  const dependencies = { authorize, target, findAssignees, resolveAssignee };
  return {
    readSkills: createDevMmCreateRuntimeSkills({ ...input, options: target }),
    proposal: createDevMmCreateProposalSkill(dependencies),
    revalidate: async (draft: unknown) => await revalidateDevMmCreateDraft(draft, dependencies),
  };
}
