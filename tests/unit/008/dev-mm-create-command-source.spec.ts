import { expect, it } from "vitest";

import { CommandGateway } from "../../../packages/platform-core/src/commanding/command-gateway.ts";
import { InMemoryCommandUnitOfWork } from "../../../packages/platform-core/src/commanding/idempotency.ts";

it("binds an idempotent command to exactly one Mattermost draft source", async () => {
  const unit = new InMemoryCommandUnitOfWork();
  const gateway = new CommandGateway(unit, { now: () => new Date("2026-12-25T00:00:00Z") }, { next: () => "command-id" });
  const context = { actor: { kind: "HUMAN" as const, principalId: "person", issuer: "issuer", subject: "subject" },
    scope: { kind: "PROJECT" as const, workspaceId: "workspace", projectId: "project" }, correlationId: "correlation",
    causationId: "causation", authorizationBasis: { kind: "PROJECT" as const, policyVersion: "1",
      membershipRef: { id: "membership", version: 1 }, entitlementRefs: [], roleAssignmentRefs: [], skillContext: "NOT_APPLICABLE" as const } };
  const intent = { clientRequestKey: "draft", commandType: "mattermost.task.create",
    capability: { key: "operational-work-item", exactContractVersion: "1.0.0", operation: "request.create", logicalRole: "PRIMARY" },
    target: { projectId: "project" }, payload: { summary: "title" }, expectedExternalState: {},
    bindingRef: { id: "binding", version: 1 }, profileRef: { id: "profile", version: 1 },
    dataClassificationKey: "INTERNAL", source: { mattermostCreateDraftId: "draft" } };
  const result = await gateway.submit(context, intent);
  expect(result.command.source).toEqual(intent.source);
  expect((await gateway.submit(context, intent)).replayed).toBe(true);
  await expect(gateway.submit(context, { ...intent, source: { ...intent.source, intakeDraftId: "other" } }))
    .rejects.toThrow("COMMAND_SOURCE_EXACTLY_ONE_REQUIRED");
});

it("keeps an assignment command tied to exactly one distinct draft source", async () => {
  const gateway = new CommandGateway(new InMemoryCommandUnitOfWork(), { now: () => new Date("2026-12-25T00:00:00Z") },
    { next: () => "assign-command-id" });
  const context = { actor: { kind: "HUMAN" as const, principalId: "person", issuer: "issuer", subject: "subject" },
    scope: { kind: "PROJECT" as const, workspaceId: "workspace", projectId: "project" }, correlationId: "correlation",
    causationId: "causation", authorizationBasis: { kind: "PROJECT" as const, policyVersion: "1",
      membershipRef: { id: "membership", version: 1 }, entitlementRefs: [], roleAssignmentRefs: [], skillContext: "NOT_APPLICABLE" as const } };
  const intent = { clientRequestKey: "assign-draft", commandType: "mattermost.task.assign",
    capability: { key: "operational-work-item", exactContractVersion: "1.0.0", operation: "request.assign", logicalRole: "PRIMARY" },
    target: { projectId: "project" }, payload: { assignee: "ivan" }, expectedExternalState: {},
    bindingRef: { id: "binding", version: 1 }, profileRef: { id: "profile", version: 1 },
    dataClassificationKey: "INTERNAL", source: { mattermostAssignDraftId: "draft" } };
  expect((await gateway.submit(context, intent)).command.source).toEqual(intent.source);
  expect((await gateway.submit(context, intent)).replayed).toBe(true);
  await expect(gateway.submit(context, { ...intent, source: { ...intent.source, mattermostCreateDraftId: "other" } }))
    .rejects.toThrow("COMMAND_SOURCE_EXACTLY_ONE_REQUIRED");
});
