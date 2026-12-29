import { isDeepStrictEqual } from "node:util";

import { type JsonValue, sha256 } from "@awp/platform-contracts";
import { type ConnectorCommand, validateConnectorCommandSnapshot } from "@awp/platform-core";

import {
  type DevMmAssignSnapshot,
  renderDevMmAssignPreview,
} from "../mattermost/dev-mm-assign-draft-store.ts";

export function isAuthorizedDevJiraAssignment(input: {
  command: ConnectorCommand;
  url: URL;
  body: unknown;
  now: Date;
}): boolean {
  try {
    const { command, url, body, now } = input;
    validateConnectorCommandSnapshot(command);
    if (
      command.commandType !== "mattermost.task.assign" ||
      command.capability.key !== "operational-work-item" ||
      command.capability.exactContractVersion !== "1.0.0" ||
      command.capability.operation !== "request.assign" ||
      command.capability.logicalRole !== "QA_REQUEST_AUTHORITY" ||
      command.actor.kind !== "HUMAN" ||
      command.status !== "DISPATCHED" ||
      command.effectGateDecision !== "ALLOWED" ||
      command.recoveryPolicy !== "NONE_AMBIGUOUS" ||
      typeof command.source.mattermostAssignDraftId !== "string" ||
      Object.keys(command.source).length !== 1 ||
      !(now instanceof Date) ||
      !Number.isFinite(now.getTime()) ||
      !(command.executionLeaseExpiresAt instanceof Date) ||
      command.executionLeaseExpiresAt.getTime() <= now.getTime() ||
      !command.payload ||
      typeof command.payload !== "object" ||
      Array.isArray(command.payload) ||
      sha256(command.payload as JsonValue) !== command.payloadHash ||
      sha256(command.target as JsonValue) !== command.targetHash ||
      url.origin !== "https://tasks.sberdevices.ru" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).join(",") !== "name"
    )
      return false;
    const snapshot = command.payload as DevMmAssignSnapshot;
    renderDevMmAssignPreview(snapshot);
    return (
      url.pathname === `/rest/api/2/issue/${snapshot.issueKey}/assignee` &&
      (body as { name?: unknown }).name === snapshot.nextAssignee &&
      isDeepStrictEqual(command.target, {
        workspaceId: command.workspaceId,
        projectId: command.projectId,
        projectKey: "RNDB2C",
        issueKey: snapshot.issueKey,
      })
    );
  } catch {
    return false;
  }
}
