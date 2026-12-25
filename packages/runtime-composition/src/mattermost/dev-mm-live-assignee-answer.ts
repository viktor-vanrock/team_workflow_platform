import { devMmLoginInMessage } from "../hermes/dev-mm-classifier.ts";
import {
  matchDevMmAssigneeNameParts,
} from "./dev-mm-assignee-candidates.ts";
import type { DevMmLiveTask } from "./dev-mm-live-assignees.ts";
import type { DevMmLiveClarificationCandidate } from "./dev-mm-live-clarifications.ts";

export type DevMmLiveAssignee = {
  connectionId: string;
  login: string;
  displayName: string;
  tasks: DevMmLiveTask[];
};

const safeKey = /^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/iu;
const safeStatus = /^[A-Z][A-Z0-9_ -]{0,63}$/u;

export function formatDevMmLiveAssigneeAnswer(input: {
  message: string;
  name: string;
  operation: "COUNT" | "LIST" | "STATUSES";
  assignees: readonly DevMmLiveAssignee[];
}):
  | { state: "NOT_FOUND"; text: string }
  | { state: "ANSWER"; text: string }
  | { state: "OPTIONS"; candidates: DevMmLiveClarificationCandidate[] }
  | { state: "TOO_MANY" }
  | { state: "INVALID" } {
  if (
    input.assignees.length > 500 ||
    input.assignees.some((assignee) => !assignee.tasks.length) ||
    input.message.length > 2000 ||
    input.name.length < 2 ||
    !(/^[\p{L}][\p{L}'’-]*(?: [\p{L}][\p{L}'’-]*){0,2}$/u.test(input.name) ||
      /^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(input.name)) ||
    input.name.length > 100
  )
    return { state: "INVALID" };
  const names = input.assignees.map((assignee) => ({
    bindingId: assignee.tasks[0]!.binding_id,
    login: assignee.login,
    displayName: assignee.displayName,
  }));
  if (new Set(names.map((candidate) => candidate.bindingId)).size !== names.length)
    return { state: "INVALID" };
  const words = input.name.toLocaleLowerCase("ru").split(" ");
  const messageWords = input.message.toLocaleLowerCase("ru").match(/[\p{L}\p{N}_'’-]+/gu) ?? [];
  const isLogin = /^[a-z0-9][a-z0-9._-]*$/iu.test(input.name);
  if (!(isLogin ? devMmLoginInMessage(input.message, input.name) : messageWords.some((_, index) => words.every((word, offset) => messageWords[index + offset] === word))))
    return { state: "INVALID" };
  const matches = isLogin
    ? names.filter((candidate) => candidate.login.toLowerCase() === input.name.toLowerCase())
    : matchDevMmAssigneeNameParts(input.message, input.name, names);
  if (!matches.length)
    return { state: "NOT_FOUND", text: `Не нашёл задач на ${input.name} среди задач AWP.` };
  if (matches.length > 10) return { state: "TOO_MANY" };
  if (matches.length > 1)
    return {
      state: "OPTIONS",
      candidates: matches.map((match) => {
        const assignee = input.assignees.find((item) => item.tasks[0]!.binding_id === match.bindingId)!;
        return {
          bindingId: match.bindingId,
          connectionId: assignee.connectionId,
          login: assignee.login,
          displayName: assignee.displayName,
        };
      }),
    };
  const assignee = input.assignees.find((item) => item.tasks[0]!.binding_id === matches[0]!.bindingId)!;
  return { state: "ANSWER", text: formatDevMmSelectedAssignee(assignee, input.operation) };
}

export function findDevMmLiveAssignee(input: {
  message: string;
  name: string;
  assignees: readonly DevMmLiveAssignee[];
}): DevMmLiveAssignee | null {
  const formatted = formatDevMmLiveAssigneeAnswer({ ...input, operation: "COUNT" });
  if (formatted.state !== "ANSWER") return null;
  const names = input.assignees.map((assignee) => ({
    bindingId: assignee.tasks[0]!.binding_id,
    login: assignee.login,
    displayName: assignee.displayName,
  }));
  const matches = /^[a-z0-9][a-z0-9._-]*$/iu.test(input.name)
    ? names.filter((candidate) => candidate.login.toLowerCase() === input.name.toLowerCase())
    : matchDevMmAssigneeNameParts(input.message, input.name, names);
  return input.assignees.find((assignee) => assignee.tasks[0]!.binding_id === matches[0]?.bindingId) ?? null;
}

export function formatDevMmSelectedAssignee(assignee: DevMmLiveAssignee, operation: "COUNT" | "LIST" | "STATUSES"): string {
  if (operation === "COUNT")
    return `${assignee.displayName}: задач среди связанных с AWP — ${assignee.tasks.length}.`;
  if (operation === "STATUSES") {
    const statuses = assignee.tasks.slice(0, 10).map((task) => task.status && safeStatus.test(task.status) ? task.status : "неизвестен");
    return `${statuses.join("\n")}${assignee.tasks.length > 10 ? "\nПоказаны первые 10 задач." : ""}`;
  }
  const lines = assignee.tasks.slice(0, 10).map((task) => {
    const key = task.external_key && safeKey.test(task.external_key) ? task.external_key : task.binding_id;
    const title = (task.title ?? "").replace(/[\p{C}\p{Z}\s]+/gu, " ").replace(/[@`*_~[\]\\<>!#|]/gu, "").trim().slice(0, 120);
    const status = task.status && safeStatus.test(task.status) ? task.status : "неизвестен";
    return `${key}${title ? ` — ${title}` : ""}: ${status}`;
  });
  return `${assignee.displayName} — связанные с AWP задачи:\n${lines.join("\n")}${assignee.tasks.length > 10 ? "\nПоказаны первые 10 задач." : ""}`;
}

export function formatDevMmSelectedKeys(assignee: DevMmLiveAssignee): string | undefined {
  const keys = assignee.tasks.slice(0, 10).map((task) => task.external_key);
  if (!keys.length || keys.some((key) => !key || !safeKey.test(key))) return undefined;
  return `${keys.join("\n")}${assignee.tasks.length > 10 ? "\nПоказаны первые 10 задач." : ""}`;
}
