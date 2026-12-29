import type { DataSource } from "typeorm";

import { type DevMmTaskFacts, parseDevMmChatRequest } from "../hermes/dev-mm-chat.ts";
import { parseDevMmClassifierResponse } from "../hermes/dev-mm-classifier.ts";
import type { DevMmThreadAction } from "../hermes/dev-mm-tool-plan.ts";
import { type DevMmDialogueChoice, devMmDialogueLoginDigest } from "./dev-mm-dialogue-choice.ts";
import { findDevMmLiveAssignee, formatDevMmLiveAssigneeAnswer, formatDevMmSelectedAssignee, formatDevMmSelectedKeys } from "./dev-mm-live-assignee-answer.ts";
import { answerDevMmLiveNamedAssignee } from "./dev-mm-live-assignee-flow.ts";
import { readDevMmLiveAssignees } from "./dev-mm-live-assignees.ts";

export async function answerDevMmThread(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  authorId: string;
  principalId: string;
  rootMessage: string;
  message: string;
  classification: unknown;
  action: DevMmThreadAction;
  contextTaskKey?: string;
  selectedChoice?: DevMmDialogueChoice;
  readIdentity: (target: { connectionId: string; externalEntityId: string }) => Promise<{ login: string; displayName: string | null } | null>;
  readTask?: (target: { connectionId: string; externalEntityId: string }) => Promise<DevMmTaskFacts>;
  renew?: () => Promise<void>;
}): Promise<{ state: "ANSWER"; text: string } | { state: "DENIED" }> {
  const clarify = { state: "ANSWER" as const, text: "Уточните, о каких задачах и каком исполнителе вы спрашиваете." };
  const outcome = <T extends { state: "ANSWER" | "DENIED" }>(reason: string, value: T): T => {
    console.log(`DEV_MM_THREAD_EXEC reason=${reason} state=${value.state}`);
    return value;
  };
  let classification: ReturnType<typeof parseDevMmClassifierResponse> | undefined;
  try {
    classification = parseDevMmClassifierResponse(input.classification);
  } catch {
    if (!input.selectedChoice) return outcome("CLASSIFICATION_INVALID", clarify);
  }
  if (!input.selectedChoice && classification?.intent !== "ASSIGNED_PERSON" && classification?.intent !== "ASSIGNED_LOGIN") return outcome("PERSON_MISSING", clarify);
  if (!input.selectedChoice && (input.action === "COUNT" || input.action === "LIST" || input.action === "STATUSES")) {
    const answer = await answerDevMmLiveNamedAssignee({
      ...input, message: input.rootMessage, classification,
      ...(input.rootMessage !== input.message ? { threadOperation: input.action } : {}),
    });
    return outcome(answer ? "NAMED_RESULT" : "NAMED_UNAVAILABLE", answer ?? clarify);
  }
  if (input.action !== "STATUS" && input.action !== "DESCRIPTION" && input.action !== "COUNT" && input.action !== "LIST" && input.action !== "STATUSES" && input.action !== "KEYS") return outcome("ACTION_UNSUPPORTED", clarify);
  if ((input.action === "STATUS" || input.action === "DESCRIPTION") && !input.readTask) return outcome("TASK_READER_MISSING", clarify);
  const name = classification?.intent === "ASSIGNED_PERSON" ? classification.name : classification?.intent === "ASSIGNED_LOGIN" ? classification.login : "";
  const read = async () => await readDevMmLiveAssignees(input);
  const initial = await read();
  if (initial.state === "DENIED") return outcome("INITIAL_DENIED", { state: "DENIED" });
  if (initial.state !== "OK") return outcome("INITIAL_UNAVAILABLE", { state: "ANSWER", text: "Не удалось проверить задачи AWP. Попробуйте позже." });
  const result = formatDevMmLiveAssigneeAnswer({ message: input.rootMessage, name, operation: "COUNT", assignees: initial.assignees });
  if (!input.selectedChoice && result.state === "NOT_FOUND") return outcome("PERSON_NOT_FOUND", { state: "ANSWER", text: result.text });
  if (!input.selectedChoice && result.state === "OPTIONS") return outcome("PERSON_AMBIGUOUS", { state: "ANSWER", text: `Уточните исполнителя: ${result.candidates.map((candidate) => `${candidate.displayName} (jira:${candidate.login})`).join(", ")}.` });
  const assignee = input.selectedChoice
    ? initial.assignees.find((candidate) => candidate.connectionId === input.selectedChoice!.connectionId &&
      candidate.tasks.some((task) => task.binding_id === input.selectedChoice!.bindingId) &&
      devMmDialogueLoginDigest(candidate.connectionId, candidate.login) === input.selectedChoice!.loginDigest)
    : findDevMmLiveAssignee({ message: input.rootMessage, name, assignees: initial.assignees });
  if (!assignee) return outcome("PERSON_UNVERIFIED", clarify);
  if (input.action === "COUNT" || input.action === "LIST" || input.action === "STATUSES" || input.action === "KEYS") {
    const current = await read();
    if (current.state === "DENIED") return outcome("RECHECK_DENIED", { state: "DENIED" });
    if (current.state !== "OK" || JSON.stringify(current.assignees) !== JSON.stringify(initial.assignees))
      return outcome("RECHECK_CHANGED", { state: "ANSWER", text: "Данные задач изменились или недоступны. Попробуйте позже." });
    if (input.action === "KEYS") {
      return outcome("KEYS_RESULT", { state: "ANSWER", text: formatDevMmSelectedKeys(assignee) ?? "Не удалось определить номера задач. Попробуйте позже." });
    }
    return outcome("LIST_RESULT", { state: "ANSWER", text: formatDevMmSelectedAssignee(assignee, input.action) });
  }
  const keys = [...input.message.matchAll(/(?<![A-Z0-9_-])[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}(?![A-Z0-9_-])/giu)].map((match) => match[0]!.toUpperCase());
  if (keys.length > 1) return outcome("MULTIPLE_KEYS", { state: "ANSWER", text: "Укажите номер одной задачи." });
  const key = keys[0] ?? input.contextTaskKey;
  const task = key ? assignee.tasks.find((item) => item.external_key?.toUpperCase() === key) : assignee.tasks.length === 1 ? assignee.tasks[0] : undefined;
  if (!task) return outcome(key ? "TASK_NOT_FOUND" : "TASK_AMBIGUOUS", { state: "ANSWER", text: key ? "Не нашёл эту задачу среди задач исполнителя в AWP." : "У исполнителя несколько задач. Укажите номер нужной задачи." });
  try {
    await input.renew?.();
    const facts = await input.readTask!({ connectionId: task.connection_id, externalEntityId: task.external_entity_id });
    parseDevMmChatRequest({ message: input.message, task: facts });
    if (!task.external_key || facts.key.toUpperCase() !== task.external_key.toUpperCase()) throw new Error("TASK_CHANGED");
    const current = await read();
    if (current.state === "DENIED") return outcome("RECHECK_DENIED", { state: "DENIED" });
    if (current.state !== "OK" || JSON.stringify(current.assignees) !== JSON.stringify(initial.assignees))
      return outcome("RECHECK_CHANGED", { state: "ANSWER", text: "Данные задач изменились или недоступны. Попробуйте позже." });
    const safe = (value: string) => value.replace(/[\p{C}@`*_~[\]\\<>!#|]/gu, " ").trim();
    return outcome("TASK_RESULT", { state: "ANSWER", text: input.action === "STATUS"
      ? `${facts.key} — ${safe(facts.title)}: ${safe(facts.status)}.`
      : `${facts.key} — ${safe(facts.title)}. Описание: ${facts.description ? safe(facts.description) : "не указано"}.` });
  } catch {
    return outcome("TASK_READ_FAILED", { state: "ANSWER", text: "Не удалось получить данные задачи. Попробуйте позже." });
  }
}
