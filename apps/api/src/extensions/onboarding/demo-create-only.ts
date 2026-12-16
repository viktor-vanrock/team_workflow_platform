import { ConflictException } from "@nestjs/common";
import type { EntityManager } from "typeorm";

const bindingConflict = (code: string): never => {
  throw new ConflictException({ status: "CONFLICT", code, message: code });
};

export async function demoCreateOnlyActive(
  manager: EntityManager,
  workspaceId: string,
): Promise<boolean> {
  const [row] = (await manager.query(
    "SELECT d.definition_version FROM workspace_work_types w JOIN work_type_definitions d ON d.id=w.active_definition_id WHERE w.workspace_id=$1 AND w.work_type_key='qa.validation' AND w.intake_state='ENABLED'",
    [workspaceId],
  )) as readonly { definition_version: string }[];
  if (row?.definition_version !== "1.6.0") return false;
  if (
    process.env.AWP_ENVIRONMENT !== "NON_PROD" ||
    process.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev"
  )
    throw new Error("QA_DEMO_CREATE_ONLY_ENVIRONMENT_REQUIRED");
  return true;
}

export async function assertDemoBindingStrategy(
  manager: EntityManager,
  workspaceId: string,
  content: Record<string, unknown>,
): Promise<void> {
  if (!(await demoCreateOnlyActive(manager, workspaceId))) return;
  const entries = content.entries;
  if (!Array.isArray(entries)) return bindingConflict("QA_DEMO_LABEL_BINDING_REQUIRED");
  const candidates = (entries as unknown[])
    .filter(
      (entry): entry is Record<string, unknown> =>
        typeof entry === "object" && entry !== null && !Array.isArray(entry),
    )
    .filter(
      (entry) =>
        entry.logicalRole === "QA_REQUEST_AUTHORITY" &&
        entry.capabilityKey === "operational-work-item",
    );
  if (candidates.length !== 1) return bindingConflict("QA_DEMO_LABEL_BINDING_REQUIRED");
  const ref = candidates[0]!.profileRef as { id?: string; version?: number } | undefined;
  const [row] = (await manager.query(
    "SELECT content FROM connector_profile_revisions WHERE workspace_id=$1 AND header_id=$2 AND version=$3 AND status='PUBLISHED'",
    [workspaceId, ref?.id, ref?.version],
  )) as readonly { content: Record<string, unknown> }[];
  const envelope = row?.content.profileConfiguration as
    { value?: Record<string, unknown> } | undefined;
  const profile = envelope?.value ?? row?.content;
  if (profile?.projectDiscriminatorStrategy !== "LABEL")
    return bindingConflict("QA_DEMO_CUSTOM_FIELD_BINDING_FORBIDDEN");
}
