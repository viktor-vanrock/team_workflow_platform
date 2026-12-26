import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { DataSource, EntityManager } from "typeorm";

import type { JsonValue } from "@awp/platform-contracts";
import { assertExactRevisionRef, CommandGateway, type ConnectorCommand, type ExactRevisionRef } from "@awp/platform-core";
import { TypeOrmUnitOfWork } from "@awp/platform-persistence-typeorm";

import { loadDevMmCreatePublishedTarget } from "../jira/dev-mm-create-published-target.ts";
import { integrationConfigurationHash } from "../onboarding/configuration-hash.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { currentDevMmPollCreateCommandAuthority } from "./dev-mm-poll-read-authority.ts";

export async function assertDevMmCreateCommandConfiguration(input: {
  manager: EntityManager;
  draft: Record<string, unknown>;
  bindingRef: ExactRevisionRef;
  profileRef: ExactRevisionRef;
  mappingRef: ExactRevisionRef;
}) {
  if (!input.manager.queryRunner?.isTransactionActive) throw new Error("DEV_MM_CREATE_COMMAND_INPUT_INVALID");
  [input.bindingRef, input.profileRef, input.mappingRef].forEach(assertExactRevisionRef);
  const bindings = await input.manager.query(`SELECT r.content FROM project_integration_binding_headers h
    JOIN project_integration_binding_revisions r ON r.workspace_id=h.workspace_id AND r.project_id=h.project_id
      AND r.header_id=h.id AND r.version=h.current_published_version
    WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.id=$3 AND r.version=$4
      AND r.content_hash=$5 AND r.status='PUBLISHED' FOR SHARE OF h`,
  [devQaWorkspaceId, devQaProjectId, input.bindingRef.id, input.bindingRef.version, input.bindingRef.contentHash]) as
    { content: Record<string, unknown> }[];
  if (bindings.length !== 1 || integrationConfigurationHash("project_integration_binding", bindings[0]!.content) !== input.bindingRef.contentHash)
    throw new Error("DEV_MM_CREATE_COMMAND_BINDING_INVALID");
  const entries = bindings[0]!.content.entries;
  if (!Array.isArray(entries) || entries.filter((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const value = entry as Record<string, unknown>;
    return value.capabilityKey === "operational-work-item" && value.exactContractVersion === "1.0.0" &&
      value.logicalRole === "QA_REQUEST_AUTHORITY" && isDeepStrictEqual(value.profileRef, input.profileRef);
  }).length !== 1) throw new Error("DEV_MM_CREATE_COMMAND_BINDING_INVALID");
  const target = await loadDevMmCreatePublishedTarget({ source: input.manager, workspaceId: devQaWorkspaceId,
    profileRef: input.profileRef, mappingRef: input.mappingRef, lock: true });
  const fields = input.draft.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("DEV_MM_CREATE_COMMAND_DRAFT_MISMATCH");
  const values = fields as Record<string, unknown>;
  if (input.draft.projectKey !== target.projectKey || !isDeepStrictEqual(values.project, { id: target.projectId }) ||
    !isDeepStrictEqual(values.issuetype, { id: target.issueTypeId }) ||
    !isDeepStrictEqual(values.labels, [target.requiredLabel]) ||
    !Object.entries(target.fixedFields).every(([key, value]) => isDeepStrictEqual(values[key], value)) ||
    Object.keys(values).some((key) => !["project", "issuetype", "summary", "description", "priority", "assignee", "labels"].includes(key) &&
      !Object.hasOwn(target.fixedFields, key)))
    throw new Error("DEV_MM_CREATE_COMMAND_DRAFT_MISMATCH");
  return target;
}

export async function enqueueDevMmCreateCommand(input: {
  source: DataSource;
  manager: EntityManager;
  env: Readonly<Record<string, string | undefined>>;
  authorId: string;
  principalId: string;
  draftId: string;
  draft: Record<string, unknown>;
  bindingRef: ExactRevisionRef;
  profileRef: ExactRevisionRef;
  mappingRef: ExactRevisionRef;
  admission: Readonly<{
    persist(manager: EntityManager, command: ConnectorCommand): Promise<void>;
    assertReplay(manager: EntityManager, command: ConnectorCommand): Promise<void>;
  }>;
}) {
  if (!input.manager.queryRunner?.isTransactionActive || input.manager.dataSource !== input.source ||
    typeof input.admission?.persist !== "function" || typeof input.admission?.assertReplay !== "function" ||
    !/^[a-z0-9]{26}$/u.test(input.authorId) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.draftId))
    throw new Error("DEV_MM_CREATE_COMMAND_INPUT_INVALID");
  const authority = await currentDevMmPollCreateCommandAuthority(input.manager, input.env, input.authorId);
  if (authority.state !== "AUTHORIZED" || authority.principalId !== input.principalId)
    throw new Error("DEV_MM_CREATE_COMMAND_ACCESS_DENIED");
  const rows = await input.manager.query(`SELECT draft FROM dev_mm_create_drafts
    WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND author_mm_user_id=$5
      AND state='CONFIRMED' AND expires_at>clock_timestamp() FOR UPDATE`,
  [input.draftId, devQaWorkspaceId, devQaProjectId, input.principalId, input.authorId]) as { draft: unknown }[];
  if (rows.length !== 1 || !isDeepStrictEqual(rows[0]!.draft, input.draft))
    throw new Error("DEV_MM_CREATE_COMMAND_DRAFT_MISMATCH");
  const target = await assertDevMmCreateCommandConfiguration(input);
  const correlationId = randomUUID();
  const gateway = new CommandGateway(new TypeOrmUnitOfWork(input.source, input.manager),
    { now: () => new Date() }, { next: randomUUID });
  const result = await gateway.submit({ actor: authority.actor, scope: { kind: "PROJECT", workspaceId: devQaWorkspaceId,
    projectId: devQaProjectId }, correlationId, causationId: correlationId, authorizationBasis: authority.basis }, {
    clientRequestKey: `mm-create:${input.draftId}`, commandType: "mattermost.task.create",
    capability: { key: "operational-work-item", exactContractVersion: "1.0.0", operation: "request.create",
      logicalRole: "QA_REQUEST_AUTHORITY" },
    target: { workspaceId: devQaWorkspaceId, projectId: devQaProjectId, projectKey: target.projectKey },
    payload: structuredClone(input.draft) as JsonValue,
    expectedExternalState: { bindingRef: { ...input.bindingRef }, profileRef: { ...input.profileRef },
      mappingRef: { ...input.mappingRef } },
    bindingRef: input.bindingRef, profileRef: input.profileRef, dataClassificationKey: authority.classification,
    source: { mattermostCreateDraftId: input.draftId }, recoveryPolicy: "NONE_AMBIGUOUS",
  });
  if (result.replayed) await input.admission.assertReplay(input.manager, result.command);
  else await input.admission.persist(input.manager, result.command);
  return result;
}
