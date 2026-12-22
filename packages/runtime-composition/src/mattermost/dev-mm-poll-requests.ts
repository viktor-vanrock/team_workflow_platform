import type { EntityManager } from "typeorm";

import {
  type DevMmSearchStatus,
  parseDevMmClassifierResponse,
} from "../hermes/dev-mm-classifier.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { currentDevMmPollReadAuthority } from "./dev-mm-poll-read-authority.ts";

export type DevMmPollIntent =
  | { readonly kind: "MINE" }
  | { readonly kind: "STATUS"; readonly key: string }
  | { readonly kind: "ASSIGNEE" }
  | {
      readonly kind: "SEARCH_TASKS";
      readonly scope: "MINE" | "PROJECT";
      readonly statuses: readonly DevMmSearchStatus[];
    }
  | { readonly kind: "UNKNOWN" };

export function parseDevMmPollRequest(message: string): DevMmPollIntent {
  if (message.length > 65_536) return { kind: "UNKNOWN" };
  const text = message.replace(/(?<![a-z0-9._-])@awp-bot(?![a-z0-9._-])/giu, " ").trim();
  if (/^мои\s+запросы[?.!]*$/iu.test(text)) return { kind: "MINE" };
  const status =
    /^статус\s+(?:запроса\s+)?([a-z][a-z0-9_]{0,31}-[1-9][0-9]{0,15}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})[?.!]*$/iu.exec(
      text,
    );
  if (status) return { kind: "STATUS", key: status[1]!.toUpperCase() };
  if (/сколько/iu.test(text) && /задач/iu.test(text)) return { kind: "ASSIGNEE" };
  return { kind: "UNKNOWN" };
}

export function devMmClassifiedIntent(message: string, value: unknown): DevMmPollIntent {
  if (value && typeof value === "object") {
    try {
      const action = parseDevMmClassifierResponse(value);
      if (action.intent === "SEARCH_TASKS") {
        if (
          /назначен|исполнител|assigned|assignee/iu.test(message) ||
          (action.scope === "PROJECT" && /\b(?:my|mine)\b|мо[ийеяихю]/iu.test(message))
        )
          return { kind: "UNKNOWN" };
        return { kind: "SEARCH_TASKS", scope: action.scope, statuses: action.statuses };
      }
    } catch {
      return { kind: "UNKNOWN" };
    }
  }
  if (value === "MINE" || value === "ASSIGNEE") return { kind: value };
  if (value !== "STATUS") return { kind: "UNKNOWN" };
  const keys = message.match(
    /(?<![a-z0-9_])(?:[a-z][a-z0-9_]{0,31}-[1-9][0-9]{0,15}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?![a-z0-9_-])/giu,
  );
  return keys?.length === 1 ? { kind: "STATUS", key: keys[0]!.toUpperCase() } : { kind: "UNKNOWN" };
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
const statusNotice = "Статус по данным AWP; может быть устаревшим.";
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
): Promise<{ readonly state: "UNBOUND" | "DENIED" | "ANSWER"; readonly text?: string }> {
  const authority = await currentDevMmPollReadAuthority(manager, env, externalUserId);
  if (authority.state !== "ALLOWED") return { state: authority.state };
  if (expectedPrincipalId && authority.principalId !== expectedPrincipalId)
    return { state: "DENIED" };
  const intent = classifiedIntent ?? parseDevMmPollRequest(message);
  if (intent.kind === "ASSIGNEE") return { state: "ANSWER", text: "данных об исполнителе нет" };
  if (intent.kind === "UNKNOWN")
    return {
      state: "ANSWER",
      text: "Доступно: мои запросы, статус запроса X, сколько задач на человеке.",
    };
  const values = [
    devQaWorkspaceId,
    devQaProjectId,
    intent.kind === "SEARCH_TASKS"
      ? intent.statuses
      : intent.kind === "MINE"
        ? authority.principalId
        : intent.key,
    ...(intent.kind === "SEARCH_TASKS" && intent.scope === "MINE" ? [authority.principalId] : []),
  ];
  const filter =
    intent.kind === "SEARCH_TASKS"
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
    return { state: "ANSWER", text: `${statusNotice}\n${render(rows[0]!)}` };
  }
  if (!rows.length) return { state: "ANSWER", text: "Запросы не найдены." };
  return {
    state: "ANSWER",
    text: `${statusNotice}\n${rows.slice(0, 10).map(render).join("\n")}${rows.length > 10 ? "\nПоказаны первые 10 запросов." : ""}`,
  };
}
