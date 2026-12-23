import type { EntityManager } from "typeorm";

import type { DevMmListFacts } from "../hermes/dev-mm-chat.ts";
import {
  type DevMmSearchStatus,
  parseDevMmClassifierResponse,
} from "../hermes/dev-mm-classifier.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { currentDevMmPollReadAuthority } from "./dev-mm-poll-read-authority.ts";

export type DevMmPollIntent =
  | { readonly kind: "MINE" }
  | { readonly kind: "STATUS"; readonly key: string }
  | { readonly kind: "TASK_DETAILS"; readonly key: string }
  | { readonly kind: "ASSIGNEE" }
  | {
      readonly kind: "ASSIGNED_TASKS";
      readonly target: "SELF" | "JIRA_LOGIN" | "JIRA_BINDING";
      readonly login?: string;
      readonly bindingId?: string;
      readonly count: boolean;
    }
  | { readonly kind: "TASK_ASSIGNEE"; readonly key: string }
  | { readonly kind: "LIST_TASKS"; readonly scope: "MINE" | "PROJECT" }
  | {
      readonly kind: "SEARCH_TASKS";
      readonly scope: "MINE" | "PROJECT";
      readonly statuses: readonly DevMmSearchStatus[];
    }
  | { readonly kind: "UNKNOWN" };

export function parseDevMmPollRequest(message: string): DevMmPollIntent {
  if (message.length > 65_536) return { kind: "UNKNOWN" };
  const text = message.replace(/(?<![a-z0-9._-])@awp-bot(?![a-z0-9._-])/giu, " ").trim();
  const assigned = parseAssignedTasks(text);
  if (assigned) return assigned;
  if (/^мои\s+запросы[?.!]*$/iu.test(text)) return { kind: "MINE" };
  const status =
    /^статус\s+(?:запроса\s+)?([a-z][a-z0-9_]{0,31}-[1-9][0-9]{0,15}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})[?.!]*$/iu.exec(
      text,
    );
  if (status) return { kind: "STATUS", key: status[1]!.toUpperCase() };
  if (/описани|содержание|о\s+ч[её]м|description/iu.test(text)) {
    const key = singleTaskKey(text);
    if (key) return { kind: "TASK_DETAILS", key };
  }
  if (/исполнител|назначен|assignee/iu.test(text) && !/сколько/iu.test(text)) {
    const key = singleTaskKey(text);
    if (key) return { kind: "TASK_ASSIGNEE", key };
  }
  if (/сколько/iu.test(text) && /задач/iu.test(text)) return { kind: "ASSIGNEE" };
  return { kind: "UNKNOWN" };
}

function parseAssignedTasks(message: string): DevMmPollIntent | undefined {
  if (!/задач/iu.test(message) || !/назначен|исполнител|сколько/iu.test(message)) return undefined;
  const count = /сколько/iu.test(message);
  const login =
    /^(?:покажи\s+)?(?:какие\s+)?(?:сколько\s+)?задач(?:и|\s+есть)?\s+(?:исполнителя\s+|назначен(?:ы|о|ные)\s+(?:на\s+)?)jira:([a-z0-9][a-z0-9._-]{0,127})[?.!]*$/iu.exec(
      message,
    );
  if (login) return { kind: "ASSIGNED_TASKS", target: "JIRA_LOGIN", login: login[1]!, count };
  if (
    /^(?:покажи\s+)?(?:какие\s+)?(?:сколько\s+)?задач(?:и)?\s+(?:назначен(?:ы|о|ные)\s+(?:мне|на\s+меня)|на\s+мне|у\s+меня)[?.!]*$/iu.test(
      message,
    )
  )
    return { kind: "ASSIGNED_TASKS", target: "SELF", count };
  return undefined;
}

function singleTaskKey(message: string): string | undefined {
  const keys = message.match(
    /(?<![a-z0-9_])(?:[a-z][a-z0-9_]{0,31}-[1-9][0-9]{0,15}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?![a-z0-9_-])/giu,
  );
  return keys?.length === 1 ? keys[0]!.toUpperCase() : undefined;
}

export function devMmClassifiedIntent(
  message: string,
  value: unknown,
  allowFallback = true,
): DevMmPollIntent {
  const text = message.replace(/(?<![a-z0-9._-])@awp-bot(?![a-z0-9._-])/giu, " ").trim();
  const assigned = parseAssignedTasks(text);
  if (allowFallback && assigned) return assigned;
  if (allowFallback && /^какие\s+сейчас\s+есть\s+(?:задачи|запросы|обращения)[?.!]*$/iu.test(text))
    return { kind: "LIST_TASKS", scope: "PROJECT" };
  if (value && typeof value === "object") {
    try {
      const action = parseDevMmClassifierResponse(value);
      if (action.intent === "ASSIGNED_LOGIN") {
        const logins = [
          ...message.matchAll(/(?<![a-z0-9._-])jira:([a-z0-9][a-z0-9._-]{0,127})/giu),
        ];
        return logins.length === 1 && logins[0]?.[1]?.toLowerCase() === action.login.toLowerCase()
          ? {
              kind: "ASSIGNED_TASKS",
              target: "JIRA_LOGIN",
              login: action.login,
              count: action.operation === "COUNT",
            }
          : { kind: "UNKNOWN" };
      }
      if (action.intent === "ASSIGNED_SELF")
        return { kind: "ASSIGNED_TASKS", target: "SELF", count: action.operation === "COUNT" };
      if (action.intent === "ASSIGNED_PERSON") return { kind: "ASSIGNEE" };
      if (action.intent === "SEARCH_TASKS" || action.intent === "LIST_TASKS") {
        if (
          /назначен|исполнител|assigned|assignee/iu.test(message) ||
          (action.scope === "PROJECT" && /\b(?:my|mine)\b|мо[ийеяихю]/iu.test(message))
        )
          return { kind: "UNKNOWN" };
        return action.intent === "LIST_TASKS"
          ? { kind: "LIST_TASKS", scope: action.scope }
          : { kind: "SEARCH_TASKS", scope: action.scope, statuses: action.statuses };
      }
    } catch {
      return { kind: "UNKNOWN" };
    }
  }
  if (value === "ASSIGNEE" && !/сколько/iu.test(message)) {
    const key = singleTaskKey(message);
    return key ? { kind: "TASK_ASSIGNEE", key } : { kind: "ASSIGNEE" };
  }
  if (value === "MINE" && /назначен|исполнител|assigned|assignee/iu.test(message))
    return { kind: "ASSIGNEE" };
  if (value === "MINE" || value === "ASSIGNEE") return { kind: value };
  if (value !== "STATUS" && value !== "TASK_DETAILS") return { kind: "UNKNOWN" };
  const key = singleTaskKey(message);
  return key ? { kind: value, key } : { kind: "UNKNOWN" };
}

export async function resolveDevMmAssigneeTarget(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  externalUserId: string,
  key: string,
) {
  const authority = await currentDevMmPollReadAuthority(manager, env, externalUserId);
  if (authority.state !== "ALLOWED") return authority;
  const rows = (await manager.query(
    `SELECT w.classification_key,b.id::text AS binding_id,b.connection_header_id,b.external_entity_id
     FROM work_items w JOIN operational_bindings b ON (b.workspace_id,b.project_id,b.work_item_id)=(w.workspace_id,w.project_id,w.id)
     WHERE w.workspace_id=$1 AND w.project_id=$2 AND (w.id::text=lower($3) OR upper(b.current_external_display_key)=upper($3))
       AND w.classification_key IN ('PUBLIC','INTERNAL') AND b.external_entity_type='REQUEST' AND b.adapter_family='jira-dc-10-v2'`,
    [devQaWorkspaceId, devQaProjectId, key],
  )) as {
    classification_key: string;
    binding_id: string;
    connection_header_id: string;
    external_entity_id: string;
  }[];
  if (rows.length !== 1) return { state: "NOT_FOUND" as const };
  const rechecked = await currentDevMmPollReadAuthority(manager, env, externalUserId, [
    rows[0]!.classification_key,
  ]);
  if (rechecked.state !== "ALLOWED" || rechecked.principalId !== authority.principalId)
    return { state: "DENIED" as const };
  return { state: "ALLOWED" as const, principalId: authority.principalId, ...rows[0]! };
}

type Row = {
  id: string;
  external_key: string | null;
  title: string | null;
  normalized_status: string | null;
  state: string;
  classification_key: string;
};
const safeKey =
  /^(?:[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/iu;
const safeStatus = /^[A-Z][A-Z0-9_ -]{0,63}$/u;
const render = (row: Row) => {
  const key = row.external_key && safeKey.test(row.external_key) ? row.external_key : row.id;
  const status = row.normalized_status ?? row.state;
  const title = (row.title ?? "")
    .replace(/[\p{C}\p{Z}\s]+/gu, " ")
    .replace(/[@`*_~[\]\\<>!#|]/gu, "")
    .trim()
    .slice(0, 120);
  return `${key}${title ? ` — ${title}` : ""}: ${safeStatus.test(status) ? status : "неизвестен"}`;
};

export async function answerDevMmPollRequest(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  externalUserId: string,
  message: string,
  classifiedIntent?: DevMmPollIntent,
  expectedPrincipalId?: string,
  includeListFacts = false,
): Promise<{
  readonly state: "UNBOUND" | "DENIED" | "ANSWER";
  readonly text?: string;
  readonly listFacts?: DevMmListFacts;
  readonly listSnapshot?: string;
}> {
  const authority = await currentDevMmPollReadAuthority(manager, env, externalUserId);
  if (authority.state !== "ALLOWED") return { state: authority.state };
  if (expectedPrincipalId && authority.principalId !== expectedPrincipalId)
    return { state: "DENIED" };
  const intent = classifiedIntent ?? parseDevMmPollRequest(message);
  if (intent.kind === "ASSIGNEE")
    return {
      state: "ANSWER",
      text: "Укажите номер задачи, чтобы узнать исполнителя, или Jira-логин в формате jira:login для поиска задач исполнителя.",
    };
  if (intent.kind === "ASSIGNED_TASKS") {
    let connectionId: string | undefined;
    let login = intent.login;
    if (intent.target === "SELF") {
      const bindings = (await manager.query(
        `SELECT e.connection_header_id,e.external_principal_id
         FROM external_principal_bindings e
         WHERE e.workspace_id=$1 AND e.principal_id=$3 AND e.provider_namespace='jira.local'
           AND e.external_principal_kind='EXTERNAL_HUMAN' AND e.state='VERIFIED'
           AND e.verified_at IS NOT NULL AND e.revoked_at IS NULL
           AND e.verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$'
           AND EXISTS (SELECT 1 FROM operational_bindings b
             WHERE b.workspace_id=e.workspace_id AND b.project_id=$2
               AND b.connection_header_id=e.connection_header_id AND b.adapter_family='jira-dc-10-v2'
               AND b.external_entity_type='REQUEST') FOR SHARE OF e`,
        [devQaWorkspaceId, devQaProjectId, authority.principalId],
      )) as { connection_header_id: string; external_principal_id: string }[];
      if (bindings.length !== 1)
        return {
          state: "ANSWER",
          text: "Не удалось определить ваш Jira-аккаунт: нет однозначной подтверждённой привязки к AWP. Укажите Jira-логин в формате jira:login.",
        };
      connectionId = bindings[0]!.connection_header_id;
      login = bindings[0]!.external_principal_id;
    }
    if (intent.target === "JIRA_BINDING") {
      if (
        !intent.bindingId ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(intent.bindingId)
      )
        return { state: "DENIED" };
      const bindings = (await manager.query(
        `SELECT e.connection_header_id,e.external_principal_id
         FROM external_principal_bindings e
         WHERE e.workspace_id=$1 AND e.id=$3 AND e.provider_namespace='jira.local'
           AND e.external_principal_kind='EXTERNAL_HUMAN' AND e.state='VERIFIED'
           AND e.verified_at IS NOT NULL AND e.revoked_at IS NULL
           AND e.verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$'
           AND EXISTS (SELECT 1 FROM operational_bindings b
             JOIN operational_projection_revisions p ON (p.workspace_id,p.project_id,p.id)=(b.workspace_id,b.project_id,b.current_projection_revision_id)
             JOIN work_items w ON (w.workspace_id,w.project_id,w.id)=(b.workspace_id,b.project_id,b.work_item_id)
             WHERE b.workspace_id=e.workspace_id AND b.project_id=$2 AND b.connection_header_id=e.connection_header_id
               AND b.adapter_family='jira-dc-10-v2' AND b.external_entity_type='REQUEST'
               AND w.classification_key IN ('PUBLIC','INTERNAL')
               AND p.authority_snapshot->'assignee'->>'externalPrincipalId'=e.external_principal_id)
         FOR SHARE OF e`,
        [devQaWorkspaceId, devQaProjectId, intent.bindingId],
      )) as { connection_header_id: string; external_principal_id: string }[];
      if (bindings.length !== 1) return { state: "DENIED" };
      connectionId = bindings[0]!.connection_header_id;
      login = bindings[0]!.external_principal_id;
    }
    if (!login || !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(login))
      return { state: "ANSWER", text: "Укажите Jira-логин в формате jira:login." };
    if (intent.target === "JIRA_LOGIN") {
      const connections = (await manager.query(
        `SELECT b.connection_header_id,array_agg(DISTINCT w.classification_key) AS classifications
         FROM work_items w JOIN operational_bindings b ON (b.workspace_id,b.project_id,b.work_item_id)=(w.workspace_id,w.project_id,w.id)
         JOIN operational_projection_revisions p ON (p.workspace_id,p.project_id,p.id)=(b.workspace_id,b.project_id,b.current_projection_revision_id)
         WHERE w.workspace_id=$1 AND w.project_id=$2 AND w.classification_key IN ('PUBLIC','INTERNAL')
           AND b.external_entity_type='REQUEST' AND b.adapter_family='jira-dc-10-v2'
           AND p.authority_snapshot->'assignee'->>'externalPrincipalId'=$3
         GROUP BY b.connection_header_id LIMIT 2`,
        [devQaWorkspaceId, devQaProjectId, login],
      )) as { connection_header_id: string; classifications: string[] }[];
      const rechecked = await currentDevMmPollReadAuthority(
        manager,
        env,
        externalUserId,
        connections.flatMap((connection) => connection.classifications),
      );
      if (rechecked.state !== "ALLOWED" || rechecked.principalId !== authority.principalId)
        return { state: "DENIED" };
      if (connections.length > 1)
        return {
          state: "ANSWER",
          text: "Этот Jira-логин встречается в нескольких подключениях AWP; однозначно определить исполнителя не удалось.",
        };
      if (connections.length === 0)
        return {
          state: "ANSWER",
          text: "В данных AWP задачи не найдены. Данные могут быть неполными или устаревшими.",
        };
      connectionId = connections[0]!.connection_header_id;
    }
    const rows = (await manager.query(
      `SELECT w.id::text,b.current_external_display_key AS external_key,w.title,w.normalized_status,w.state,w.classification_key,
              count(*) OVER()::text AS total,
              bool_or(w.classification_key='PUBLIC') OVER() AS has_public,
              bool_or(w.classification_key='INTERNAL') OVER() AS has_internal
       FROM work_items w JOIN operational_bindings b ON (b.workspace_id,b.project_id,b.work_item_id)=(w.workspace_id,w.project_id,w.id)
       JOIN operational_projection_revisions p ON (p.workspace_id,p.project_id,p.id)=(b.workspace_id,b.project_id,b.current_projection_revision_id)
       WHERE w.workspace_id=$1 AND w.project_id=$2 AND w.classification_key IN ('PUBLIC','INTERNAL')
         AND b.external_entity_type='REQUEST' AND b.adapter_family='jira-dc-10-v2'
         AND b.connection_header_id=$4
         AND p.authority_snapshot->'assignee'->>'externalPrincipalId'=$3
       ORDER BY w.created_at DESC,w.id DESC LIMIT 11`,
      [devQaWorkspaceId, devQaProjectId, login, connectionId],
    )) as (Row & { total: string; has_public: boolean; has_internal: boolean })[];
    const classifications = [
      ...rows.map((row) => row.classification_key),
      ...(rows[0]?.has_public ? ["PUBLIC"] : []),
      ...(rows[0]?.has_internal ? ["INTERNAL"] : []),
    ];
    const rechecked = await currentDevMmPollReadAuthority(manager, env, externalUserId, [
      ...new Set(classifications),
    ]);
    if (rechecked.state !== "ALLOWED" || rechecked.principalId !== authority.principalId)
      return { state: "DENIED" };
    const note = "Только задачи, связанные с AWP; данные могут быть неполными или устаревшими.";
    const total = rows[0]?.total ?? "0";
    const countText = `По данным AWP найдено задач: ${total}. ${note}`;
    return {
      state: "ANSWER",
      text: intent.count
        ? countText
        : `${rows.length ? rows.slice(0, 10).map(render).join("\n") : "В данных AWP задачи не найдены."}${rows.length > 10 ? "\nПоказаны первые 10 задач." : ""}\n${note}`,
      ...(includeListFacts && (intent.count || rows.length)
        ? {
            listFacts: {
              lines: intent.count ? [countText] : rows.slice(0, 10).map(render),
              hasMore: !intent.count && rows.length > 10,
              scope: "ASSIGNED" as const,
            },
            listSnapshot: JSON.stringify({
              principalId: authority.principalId,
              connectionId,
              login,
              rows,
            }),
          }
        : {}),
    };
  }
  if (intent.kind === "TASK_ASSIGNEE")
    return {
      state: "ANSWER",
      text: "Не удалось получить данные об исполнителе. Попробуйте позже.",
    };
  if (intent.kind === "TASK_DETAILS")
    return { state: "ANSWER", text: "Не удалось получить данные задачи. Попробуйте позже." };
  if (intent.kind === "UNKNOWN")
    return {
      state: "ANSWER",
      text: "Доступно: мои запросы, список задач проекта, статус, описание и исполнитель задачи по номеру.",
    };
  const values = [
    devQaWorkspaceId,
    devQaProjectId,
    ...(intent.kind === "LIST_TASKS"
      ? intent.scope === "MINE"
        ? [authority.principalId]
        : []
      : [
          intent.kind === "SEARCH_TASKS"
            ? intent.statuses
            : intent.kind === "MINE"
              ? authority.principalId
              : intent.key,
        ]),
    ...(intent.kind === "SEARCH_TASKS" && intent.scope === "MINE" ? [authority.principalId] : []),
  ];
  const filter =
    intent.kind === "LIST_TASKS"
      ? intent.scope === "MINE"
        ? "w.created_by=$3"
        : "TRUE"
      : intent.kind === "SEARCH_TASKS"
        ? `COALESCE(w.normalized_status,w.state)=ANY($3::text[])${intent.scope === "MINE" ? " AND w.created_by=$4" : ""}`
        : intent.kind === "MINE"
          ? "w.created_by=$3"
          : "(w.id::text=lower($3) OR upper(b.current_external_display_key)=upper($3))";
  const rows = (await manager.query(
    `SELECT w.id::text,b.current_external_display_key AS external_key,w.title,w.normalized_status,w.state,w.classification_key
     FROM work_items w LEFT JOIN operational_bindings b ON (b.workspace_id,b.project_id,b.work_item_id)=(w.workspace_id,w.project_id,w.id)
     WHERE w.workspace_id=$1 AND w.project_id=$2 AND ${filter} AND w.classification_key IN ('PUBLIC','INTERNAL')
     ORDER BY w.created_at DESC,w.id DESC LIMIT 11`,
    values,
  )) as Row[];
  const rechecked = await currentDevMmPollReadAuthority(
    manager,
    env,
    externalUserId,
    rows.map((row) => row.classification_key),
  );
  if (rechecked.state !== "ALLOWED" || rechecked.principalId !== authority.principalId)
    return { state: "DENIED" };
  if (intent.kind === "STATUS") {
    if (rows.length !== 1) return { state: "ANSWER", text: "Запрос не найден или недоступен." };
    return { state: "ANSWER", text: render(rows[0]!) };
  }
  if (!rows.length) return { state: "ANSWER", text: "Запросы не найдены." };
  return {
    state: "ANSWER",
    text: `${intent.kind === "LIST_TASKS" && intent.scope === "PROJECT" ? "Последние задачи проекта в AWP:\n" : ""}${rows.slice(0, 10).map(render).join("\n")}${rows.length > 10 ? "\nПоказаны первые 10 запросов." : ""}`,
    ...(includeListFacts
      ? {
          listFacts: {
            lines: rows.slice(0, 10).map(render),
            hasMore: rows.length > 10,
            scope: intent.kind === "MINE" ? "MINE" : intent.scope,
          },
          listSnapshot: JSON.stringify({ principalId: authority.principalId, rows }),
        }
      : {}),
  };
}
