import type { DataSource, EntityManager } from "typeorm";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { currentDevMmPollReadAuthority } from "./dev-mm-poll-read-authority.ts";

type Candidate = {
  binding_id: string;
  connection_id: string;
  login: string;
  external_entity_id: string;
  classification: string;
};

type NamedCandidate = { bindingId: string; login: string; displayName: string };

export async function hasDevMmCompleteAssigneeCoverage(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  authorId: string;
  principalId: string;
}): Promise<boolean> {
  return await input.source.transaction(async (manager) => {
    const authority = await currentDevMmPollReadAuthority(manager, input.env, input.authorId);
    if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return false;
    const rows = (await manager.query(
      `SELECT w.classification_key,
        bool_or(p.id IS NULL OR (p.authority_snapshot->'assignee'->>'externalPrincipalId' IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM external_principal_bindings e
          WHERE e.workspace_id=b.workspace_id AND e.connection_header_id=b.connection_header_id
            AND e.provider_namespace='jira.local' AND e.external_principal_kind='EXTERNAL_HUMAN'
            AND e.state='VERIFIED' AND e.revoked_at IS NULL AND e.verified_at IS NOT NULL
            AND e.verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$'
            AND e.external_principal_id=p.authority_snapshot->'assignee'->>'externalPrincipalId'
        ))) AS uncovered
       FROM operational_bindings b
       LEFT JOIN operational_projection_revisions p ON (p.workspace_id,p.project_id,p.id)=(b.workspace_id,b.project_id,b.current_projection_revision_id)
       JOIN work_items w ON (w.workspace_id,w.project_id,w.id)=(b.workspace_id,b.project_id,b.work_item_id)
       WHERE b.workspace_id=$1 AND b.project_id=$2 AND b.external_entity_type='REQUEST'
         AND b.adapter_family='jira-dc-10-v2' AND w.classification_key IN ('PUBLIC','INTERNAL')
       GROUP BY w.classification_key`,
      [devQaWorkspaceId, devQaProjectId],
    )) as { classification_key: string; uncovered: boolean }[];
    const rechecked = await currentDevMmPollReadAuthority(
      manager,
      input.env,
      input.authorId,
      rows.map((row) => row.classification_key),
    );
    return (
      rechecked.state === "ALLOWED" &&
      rechecked.principalId === input.principalId &&
      rows.every((row) => !row.uncovered)
    );
  });
}

function validNameQuery(
  message: string,
  name: string,
  candidates: readonly NamedCandidate[],
): boolean {
  if (
    message.length > 2000 ||
    name.length < 2 ||
    name.length > 100 ||
    !/^[\p{L}][\p{L}'’-]*(?: [\p{L}][\p{L}'’-]*){0,2}$/u.test(name) ||
    candidates.length > 500 ||
    new Set(candidates.map((candidate) => candidate.bindingId)).size !== candidates.length
  )
    return false;
  const words = name.toLocaleLowerCase("ru").split(" ");
  const messageWords = message.toLocaleLowerCase("ru").match(/[\p{L}\p{N}_'’-]+/gu) ?? [];
  if (
    !messageWords.some((_, index) =>
      words.every((word, offset) => messageWords[index + offset] === word),
    )
  )
    return false;
  return true;
}

export function matchDevMmAssigneeCandidates(
  message: string,
  name: string,
  candidates: readonly NamedCandidate[],
): NamedCandidate[] {
  if (!validNameQuery(message, name, candidates)) return [];
  const words = name.toLocaleLowerCase("ru").split(" ");
  return candidates.filter((candidate) => {
    const displayWords = candidate.displayName.toLocaleLowerCase("ru").match(/[\p{L}'’-]+/gu) ?? [];
    return displayWords.some((_, index) =>
      words.every((word, offset) => displayWords[index + offset] === word),
    );
  });
}

export function suggestDevMmAssigneeCandidates(
  message: string,
  name: string,
  candidates: readonly NamedCandidate[],
): NamedCandidate[] {
  if (!validNameQuery(message, name, candidates) || name.includes(" ")) return [];
  const requested = name.toLocaleLowerCase("ru");
  return candidates.filter((candidate) => {
    const words = candidate.displayName.toLocaleLowerCase("ru").match(/[\p{L}'’-]+/gu) ?? [];
    return words.some((word) => matchesDevMmNameWord(word, requested));
  });
}

function matchesDevMmNameWord(word: string, requested: string): boolean {
  if (word === requested) return true;
  if (requested.length >= 3 && word.startsWith(requested)) return true;
  if (!/^[а-яё]{3,}$/u.test(word)) return false;
  if (/[ая]$/u.test(word)) {
    const stem = word.slice(0, -1);
    return ["ы", "и", "е", "у", "ю", "ой", "ей"].some((ending) => requested === stem + ending);
  }
  return ["а", "я", "у", "ю", "е", "ом", "ем"].some((ending) => requested === word + ending);
}

export function matchDevMmAssigneeNameParts(
  message: string,
  name: string,
  candidates: readonly NamedCandidate[],
): NamedCandidate[] {
  if (!validNameQuery(message, name, candidates)) return [];
  const requested = name.toLocaleLowerCase("ru").split(" ");
  return candidates.filter((candidate) => {
    const words = candidate.displayName.toLocaleLowerCase("ru").match(/[\p{L}'’-]+/gu) ?? [];
    const matchParts = (index: number, used: ReadonlySet<number>): boolean => {
      if (index === requested.length) return true;
      return words.some((word, wordIndex) =>
        !used.has(wordIndex) && matchesDevMmNameWord(word, requested[index]!) &&
        matchParts(index + 1, new Set([...used, wordIndex])),
      );
    };
    return matchParts(0, new Set());
  });
}

async function loadCandidates(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  authorId: string,
  expectedPrincipalId?: string,
) {
  const authority = await currentDevMmPollReadAuthority(manager, env, authorId);
  if (
    authority.state !== "ALLOWED" ||
    (expectedPrincipalId && authority.principalId !== expectedPrincipalId)
  )
    return null;
  const candidates = (await manager.query(
    `SELECT DISTINCT ON (e.id) e.id::text AS binding_id,e.connection_header_id AS connection_id,
            e.external_principal_id AS login,b.external_entity_id,w.classification_key AS classification
     FROM external_principal_bindings e
     JOIN operational_bindings b ON b.workspace_id=e.workspace_id AND b.connection_header_id=e.connection_header_id
     JOIN operational_projection_revisions p ON (p.workspace_id,p.project_id,p.id)=(b.workspace_id,b.project_id,b.current_projection_revision_id)
     JOIN work_items w ON (w.workspace_id,w.project_id,w.id)=(b.workspace_id,b.project_id,b.work_item_id)
     WHERE e.workspace_id=$1 AND b.project_id=$2 AND e.provider_namespace='jira.local'
       AND e.external_principal_kind='EXTERNAL_HUMAN' AND e.state='VERIFIED' AND e.revoked_at IS NULL
       AND e.verified_at IS NOT NULL AND e.verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$'
       AND e.external_principal_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
       AND b.external_entity_type='REQUEST' AND b.adapter_family='jira-dc-10-v2'
       AND w.classification_key IN ('PUBLIC','INTERNAL')
       AND p.authority_snapshot->'assignee'->>'externalPrincipalId'=e.external_principal_id
     ORDER BY e.id,b.id LIMIT 11`,
    [devQaWorkspaceId, devQaProjectId],
  )) as Candidate[];
  const rechecked = await currentDevMmPollReadAuthority(
    manager,
    env,
    authorId,
    candidates.map((candidate) => candidate.classification),
  );
  if (rechecked.state !== "ALLOWED" || rechecked.principalId !== authority.principalId) return null;
  return { principalId: authority.principalId, candidates };
}

export async function readDevMmAssigneeCandidates(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  authorId: string;
  readIdentity: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<{ login: string; displayName: string | null } | null>;
}): Promise<
  | { state: "DENIED" | "TOO_MANY" | "CHANGED" | "UNAVAILABLE" }
  | {
      state: "OK";
      principalId: string;
      candidates: { bindingId: string; login: string; displayName: string }[];
    }
> {
  if (!/^[a-z0-9]{26}$/u.test(input.authorId)) throw new Error("DEV_MM_ASSIGNEE_INPUT_INVALID");
  const load = async (expectedPrincipalId?: string) =>
    await input.source.transaction((manager) =>
      loadCandidates(manager, input.env, input.authorId, expectedPrincipalId),
    );
  const initial = await load();
  if (!initial) return { state: "DENIED" };
  if (initial.candidates.length > 10) return { state: "TOO_MANY" };
  const snapshot = JSON.stringify(initial.candidates);
  const candidates: { bindingId: string; login: string; displayName: string }[] = [];
  for (const candidate of initial.candidates) {
    const before = await load(initial.principalId);
    if (!before) return { state: "DENIED" };
    if (JSON.stringify(before.candidates) !== snapshot) return { state: "CHANGED" };
    let identity: Awaited<ReturnType<typeof input.readIdentity>>;
    try {
      identity = await input.readIdentity({
        connectionId: candidate.connection_id,
        externalEntityId: candidate.external_entity_id,
      });
    } catch {
      return { state: "UNAVAILABLE" };
    }
    const after = await load(initial.principalId);
    if (!after) return { state: "DENIED" };
    if (JSON.stringify(after.candidates) !== snapshot) return { state: "CHANGED" };
    if (
      !identity ||
      identity.login !== candidate.login ||
      typeof identity.displayName !== "string" ||
      !identity.displayName.trim() ||
      identity.displayName.length > 128 ||
      /[\p{C}@`*_~[\]\\<>!#|]/u.test(identity.displayName)
    )
      return { state: "UNAVAILABLE" };
    candidates.push({
      bindingId: candidate.binding_id,
      login: identity.login,
      displayName: identity.displayName,
    });
  }
  return { state: "OK", principalId: initial.principalId, candidates };
}
