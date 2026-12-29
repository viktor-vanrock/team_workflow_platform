import type { EntityManager } from "typeorm";

import { resolveDevMmCreateAssignee } from "./dev-mm-create-assignee.ts";
import { resolveDevMmCreateOidcAssignee } from "./dev-mm-create-oidc-assignee.ts";

export async function resolveDevMmCreateAssigneeWithOidc(input: {
  manager: EntityManager;
  workspaceId: string;
  connectionId: string;
  providerNamespace: string;
  issuer: string;
  principalId: string;
  authorize: () => Promise<boolean>;
  jiraUserIsActive: (login: string) => Promise<boolean>;
}) {
  const explicit = await resolveDevMmCreateAssignee(input);
  if (explicit.state !== "UNBOUND") return explicit;
  return await resolveDevMmCreateOidcAssignee(input);
}
