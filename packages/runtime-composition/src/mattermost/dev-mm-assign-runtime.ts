import type { DataSource, EntityManager } from "typeorm";

import { assertExactRevisionRef, type ExactRevisionRef } from "@awp/platform-core";

import { createDevMmAssignmentReader } from "../jira/dev-mm-assign-http.ts";
import { loadDevMmCreatePublishedTarget } from "../jira/dev-mm-create-published-target.ts";
import { createDevMmCreateUserHttp } from "../jira/dev-mm-create-user-http.ts";
import { type DeploymentPolicy, devMmCreateBindingsAllowed } from "../pilot/deployment-config.ts";
import { devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { type DevMmAssignSnapshot } from "./dev-mm-assign-draft-store.ts";
import { prepareDevMmAssignDraft, revalidateDevMmAssignDraft } from "./dev-mm-assign-prepare.ts";
import { findDevMmCreateAssignees, resolveDevMmCreateAssignee } from "./dev-mm-create-assignee.ts";
import { resolveDevMmCreateAssigneeWithOidc } from "./dev-mm-create-assignee-resolver.ts";
import { currentDevMmPollAssignAuthority } from "./dev-mm-poll-read-authority.ts";

export function createDevMmAssignRuntime(input: {
  source: DataSource;
  env: NodeJS.ProcessEnv;
  deployment: DeploymentPolicy;
  authorId: string;
  principalId: string;
  connectionId: string;
  identityIssuer?: string;
  profileRef: ExactRevisionRef;
  mappingRef: ExactRevisionRef;
  endpoint: string;
  transport: typeof fetch;
  renew: () => Promise<void>;
}) {
  if (
    !input.source.isInitialized ||
    input.env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED !== "true" ||
    !devMmCreateBindingsAllowed(input.deployment, input.env) ||
    !/^[a-z0-9]{26}$/u.test(input.authorId) ||
    ![input.principalId, input.connectionId].every((id) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id),
    ) ||
    input.endpoint !== "https://tasks.sberdevices.ru" ||
    typeof input.transport !== "function" ||
    typeof input.renew !== "function"
  )
    throw new Error("DEV_MM_ASSIGN_RUNTIME_CONFIG_INVALID");
  [input.profileRef, input.mappingRef].forEach(assertExactRevisionRef);
  if (
    input.profileRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149106" ||
    input.profileRef.version !== 1 ||
    input.mappingRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149105" ||
    input.mappingRef.version !== 1
  )
    throw new Error("DEV_MM_ASSIGN_RUNTIME_CONFIG_INVALID");
  const authorizeIn = async (manager: EntityManager) => {
    if (input.env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED !== "true") return false;
    const current = await currentDevMmPollAssignAuthority(manager, input.env, input.authorId, [
      "INTERNAL",
    ]);
    return current.state === "ALLOWED" && current.principalId === input.principalId;
  };
  const authorize = async () => {
    await input.renew();
    if (!(await input.source.transaction(authorizeIn))) return false;
    await loadDevMmCreatePublishedTarget({
      source: input.source,
      workspaceId: devQaWorkspaceId,
      profileRef: input.profileRef,
      mappingRef: input.mappingRef,
    });
    return await input.source.transaction(authorizeIn);
  };
  const common = {
    workspaceId: devQaWorkspaceId,
    connectionId: input.connectionId,
    providerNamespace: "jira.local",
  };
  const findAssignees = async (query: string) => {
    const found = await input.source.transaction(
      async (manager) =>
        await findDevMmCreateAssignees({
          ...common,
          manager,
          query,
          authorize: async () => await authorizeIn(manager),
        }),
    );
    if (found.state === "OK") return found;
    return found.state === "DENIED" ? { state: "DENIED" as const } : { state: "TOO_MANY" as const };
  };
  const jiraUserIsActive = createDevMmCreateUserHttp({
    endpoint: input.endpoint,
    transport: input.transport,
  });
  const resolveAssignee = async (principalId: string) =>
    await input.source.transaction(async (manager) => {
      const params = {
        ...common,
        manager,
        principalId,
        authorize: async () => await authorizeIn(manager),
      };
      return input.identityIssuer
        ? await resolveDevMmCreateAssigneeWithOidc({
            ...params,
            issuer: input.identityIssuer,
            jiraUserIsActive,
          })
        : await resolveDevMmCreateAssignee(params);
    });
  const dependencies = {
    authorize,
    readIssue: createDevMmAssignmentReader(input),
    findAssignees,
    resolveAssignee,
  };
  return {
    authorize,
    authorizeIn,
    prepare: async (request: { issueKey: string; assigneeQuery: string }) =>
      await prepareDevMmAssignDraft({ ...dependencies, ...request }),
    revalidate: async (snapshot: DevMmAssignSnapshot) =>
      await revalidateDevMmAssignDraft(snapshot, dependencies),
  };
}
