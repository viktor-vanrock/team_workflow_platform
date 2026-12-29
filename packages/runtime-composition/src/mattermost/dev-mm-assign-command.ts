import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { DataSource, EntityManager } from "typeorm";

import type { JsonValue } from "@awp/platform-contracts";
import {
  assertExactRevisionRef,
  CommandGateway,
  type ConnectorCommand,
  type ExactRevisionRef,
} from "@awp/platform-core";
import { TypeOrmUnitOfWork } from "@awp/platform-persistence-typeorm";

import { loadDevMmCreatePublishedTarget } from "../jira/dev-mm-create-published-target.ts";
import { integrationConfigurationHash } from "../onboarding/configuration-hash.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { type DevMmAssignSnapshot,renderDevMmAssignPreview } from "./dev-mm-assign-draft-store.ts";
import { currentDevMmPollAssignCommandAuthority } from "./dev-mm-poll-read-authority.ts";

export async function assertDevMmAssignConfiguration(input: {
  manager: EntityManager;
  bindingRef: ExactRevisionRef;
  profileRef: ExactRevisionRef;
  mappingRef: ExactRevisionRef;
}) {
  if (!input.manager.queryRunner?.isTransactionActive)
    throw new Error("DEV_MM_ASSIGN_COMMAND_TRANSACTION_REQUIRED");
  [input.bindingRef, input.profileRef, input.mappingRef].forEach(assertExactRevisionRef);
  if (
    input.bindingRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149107" ||
    input.bindingRef.version !== 1 ||
    input.profileRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149106" ||
    input.profileRef.version !== 1 ||
    input.mappingRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149105" ||
    input.mappingRef.version !== 1
  )
    throw new Error("DEV_MM_ASSIGN_COMMAND_CONFIGURATION_INVALID");
  const rows = (await input.manager.query(
    `SELECT r.content FROM project_integration_binding_headers h
    JOIN project_integration_binding_revisions r ON r.workspace_id=h.workspace_id AND r.project_id=h.project_id
      AND r.header_id=h.id AND r.version=h.current_published_version
    WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.id=$3 AND r.version=$4
      AND r.content_hash=$5 AND r.status='PUBLISHED' FOR SHARE OF h`,
    [
      devQaWorkspaceId,
      devQaProjectId,
      input.bindingRef.id,
      input.bindingRef.version,
      input.bindingRef.contentHash,
    ],
  )) as { content: Record<string, unknown> }[];
  if (
    rows.length !== 1 ||
    integrationConfigurationHash("project_integration_binding", rows[0]!.content) !==
      input.bindingRef.contentHash
  )
    throw new Error("DEV_MM_ASSIGN_COMMAND_CONFIGURATION_INVALID");
  const entries = rows[0]!.content.entries;
  if (
    !Array.isArray(entries) ||
    entries.filter((entry: unknown) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const value = entry as Record<string, unknown>;
      return (
        value.capabilityKey === "operational-work-item" &&
        value.exactContractVersion === "1.0.0" &&
        value.logicalRole === "QA_REQUEST_AUTHORITY" &&
        isDeepStrictEqual(value.profileRef, input.profileRef)
      );
    }).length !== 1
  )
    throw new Error("DEV_MM_ASSIGN_COMMAND_CONFIGURATION_INVALID");
  const target = await loadDevMmCreatePublishedTarget({
    source: input.manager,
    workspaceId: devQaWorkspaceId,
    profileRef: input.profileRef,
    mappingRef: input.mappingRef,
    lock: true,
  });
  if (target.projectKey !== "RNDB2C" || target.requiredLabel !== "awp")
    throw new Error("DEV_MM_ASSIGN_COMMAND_CONFIGURATION_INVALID");
}

export async function enqueueDevMmAssignCommand(input: {
  source: DataSource;
  manager: EntityManager;
  env: Readonly<Record<string, string | undefined>>;
  authorId: string;
  principalId: string;
  draftId: string;
  snapshot: DevMmAssignSnapshot;
  bindingRef: ExactRevisionRef;
  profileRef: ExactRevisionRef;
  mappingRef: ExactRevisionRef;
  admission: Readonly<{
    persist(manager: EntityManager, command: ConnectorCommand): Promise<void>;
    assertReplay(manager: EntityManager, command: ConnectorCommand): Promise<void>;
  }>;
}) {
  if (
    input.env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED !== "true" ||
    !input.manager.queryRunner?.isTransactionActive ||
    input.manager.dataSource !== input.source ||
    typeof input.admission?.persist !== "function" ||
    typeof input.admission?.assertReplay !== "function" ||
    !/^[a-z0-9]{26}$/u.test(input.authorId) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.draftId)
  )
    throw new Error("DEV_MM_ASSIGN_COMMAND_INPUT_INVALID");
  renderDevMmAssignPreview(input.snapshot);
  const authority = await currentDevMmPollAssignCommandAuthority(
    input.manager,
    input.env,
    input.authorId,
  );
  if (authority.state !== "AUTHORIZED" || authority.principalId !== input.principalId)
    throw new Error("DEV_MM_ASSIGN_COMMAND_ACCESS_DENIED");
  const rows = (await input.manager.query(
    `SELECT issue_key,issue_summary,previous_assignee,next_principal_id,next_assignee
    FROM dev_mm_assign_drafts WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
    AND author_mm_user_id=$5 AND state='CONFIRMED' AND expires_at>clock_timestamp() FOR UPDATE`,
    [input.draftId, devQaWorkspaceId, devQaProjectId, input.principalId, input.authorId],
  )) as {
    issue_key: string;
    issue_summary: string;
    previous_assignee: string | null;
    next_principal_id: string;
    next_assignee: string;
  }[];
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    !isDeepStrictEqual(input.snapshot, {
      issueKey: row.issue_key,
      summary: row.issue_summary,
      previousAssignee: row.previous_assignee,
      nextPrincipalId: row.next_principal_id,
      nextAssignee: row.next_assignee,
    })
  )
    throw new Error("DEV_MM_ASSIGN_COMMAND_DRAFT_MISMATCH");
  await assertDevMmAssignConfiguration(input);
  const correlationId = randomUUID();
  const gateway = new CommandGateway(
    new TypeOrmUnitOfWork(input.source, input.manager),
    { now: () => new Date() },
    { next: randomUUID },
  );
  const result = await gateway.submit(
    {
      actor: authority.actor,
      scope: { kind: "PROJECT", workspaceId: devQaWorkspaceId, projectId: devQaProjectId },
      correlationId,
      causationId: correlationId,
      authorizationBasis: authority.basis,
    },
    {
      clientRequestKey: `mm-assign:${input.draftId}`,
      commandType: "mattermost.task.assign",
      capability: {
        key: "operational-work-item",
        exactContractVersion: "1.0.0",
        operation: "request.assign",
        logicalRole: "QA_REQUEST_AUTHORITY",
      },
      target: {
        workspaceId: devQaWorkspaceId,
        projectId: devQaProjectId,
        projectKey: "RNDB2C",
        issueKey: input.snapshot.issueKey,
      },
      payload: structuredClone(input.snapshot) as JsonValue,
      expectedExternalState: {
        bindingRef: { ...input.bindingRef },
        profileRef: { ...input.profileRef },
        mappingRef: { ...input.mappingRef },
      },
      bindingRef: input.bindingRef,
      profileRef: input.profileRef,
      dataClassificationKey: authority.classification,
      source: { mattermostAssignDraftId: input.draftId },
      recoveryPolicy: "NONE_AMBIGUOUS",
    },
  );
  if (result.replayed) await input.admission.assertReplay(input.manager, result.command);
  else await input.admission.persist(input.manager, result.command);
  return result;
}
