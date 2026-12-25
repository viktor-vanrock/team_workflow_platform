import type { DataSource } from "typeorm";

import { devMmLoginInMessage, parseDevMmClassifierResponse } from "../hermes/dev-mm-classifier.ts";
import { formatDevMmLiveAssigneeAnswer } from "./dev-mm-live-assignee-answer.ts";
import { readDevMmLiveAssignees } from "./dev-mm-live-assignees.ts";
import { createDevMmLiveClarification } from "./dev-mm-live-clarifications.ts";

export function parseDevMmStandaloneNamedTasks(message: string):
  | { intent: "ASSIGNED_PERSON"; name: string; operation: "COUNT" | "LIST" }
  | undefined {
  const text = message.replace(/(?<![a-z0-9._-])@awp-bot(?![a-z0-9._-])/giu, " ").trim();
  const match = /^(какие|сколько)\s+(?:задачи|задач)\s+(?:есть\s+)?у\s+([^?.!]+)[?.!]*$/iu.exec(text);
  if (!match) return undefined;
  const name = match[2]!.trim().replace(/\s+/gu, " ");
  if (!name || name.length > 100 || !/^[А-ЯЁ][а-яё'’-]+(?: [А-ЯЁ][а-яё'’-]+){0,2}$/u.test(name))
    return undefined;
  return { intent: "ASSIGNED_PERSON", name, operation: /^сколько$/iu.test(match[1]!) ? "COUNT" : "LIST" };
}

export function parseDevMmNamedExistenceQuestion(message: string):
  | { intent: "ASSIGNED_PERSON"; name: string; operation: "COUNT" }
  | undefined {
  const text = message.replace(/(?<![a-z0-9._-])@awp-bot(?![a-z0-9._-])/giu, " ").trim();
  const match = /^есть\s+(?:ли\s+)?задачи\s+на\s+([а-яё][а-яё'’-]{1,99}(?:\s+[а-яё][а-яё'’-]{1,99}){0,2})[?.!]*$/iu.exec(text);
  if (!match) return undefined;
  const name = match[1]!;
  if (name.length > 100 || (name.includes(" ") && !name.split(/\s+/u).every((word) => /^[А-ЯЁ][а-яё'’-]+$/u.test(word)))) return undefined;
  return { intent: "ASSIGNED_PERSON", name: name.replace(/\s+/gu, " "), operation: "COUNT" };
}

export async function answerDevMmLiveNamedAssignee(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  authorId: string;
  principalId: string;
  postId?: string;
  message: string;
  classification: unknown;
  threadOperation?: "COUNT" | "LIST";
  readIdentity: (target: { connectionId: string; externalEntityId: string }) => Promise<{ login: string; displayName: string | null } | null>;
  renew?: () => Promise<void>;
}): Promise<
  | { state: "ANSWER"; text: string; clarification?: { id: string; principalId: string; live: true } }
  | { state: "DENIED" }
  | null
> {
  let classification: ReturnType<typeof parseDevMmClassifierResponse>;
  try {
    classification = parseDevMmClassifierResponse(input.classification);
  } catch {
    console.log("DEV_MM_NAMED stage=CLASSIFICATION state=INVALID");
    return null;
  }
  const asksCount = /сколько|число|количество/iu.test(input.message);
  const asksExistence = /(?<![\p{L}\p{N}])есть(?![\p{L}\p{N}])/iu.test(input.message);
  if (
    (classification.intent !== "ASSIGNED_PERSON" && classification.intent !== "ASSIGNED_LOGIN") ||
    (!input.threadOperation && (
      !/задач|обращени|запрос/iu.test(input.message) ||
      /\b[A-Z][A-Z0-9_]*-\d+\b/iu.test(input.message) ||
      (classification.operation === "COUNT" && !asksCount && !asksExistence) ||
      (classification.operation === "LIST" && asksCount)
    ))
  ) {
    console.log("DEV_MM_NAMED stage=CLASSIFICATION state=UNSUPPORTED");
    return null;
  }
  const name = classification.intent === "ASSIGNED_LOGIN" ? classification.login : classification.name;
  if (classification.intent === "ASSIGNED_LOGIN" && !devMmLoginInMessage(input.message, name)) {
    console.log("DEV_MM_NAMED stage=CLASSIFICATION state=SOURCE_MISMATCH");
    return null;
  }
  const read = async () => await readDevMmLiveAssignees(input);
  const first = await read();
  console.log(`DEV_MM_NAMED stage=INITIAL state=${first.state}`);
  if (first.state === "DENIED") return { state: "DENIED" };
  if (first.state !== "OK")
    return { state: "ANSWER", text: "Не удалось проверить исполнителей задач AWP. Попробуйте позже." };
  const answer = formatDevMmLiveAssigneeAnswer({
    message: input.message, name, operation: input.threadOperation ?? classification.operation, assignees: first.assignees,
  });
  console.log(`DEV_MM_NAMED stage=MATCH state=${answer.state}`);
  if (answer.state === "INVALID") return null;
  if (answer.state === "TOO_MANY")
    return { state: "ANSWER", text: "Подходит слишком много людей. Укажите имя и фамилию или Jira-логин." };
  const current = await read();
  console.log(`DEV_MM_NAMED stage=RECHECK state=${current.state === "OK" && JSON.stringify(current.assignees) !== JSON.stringify(first.assignees) ? "CHANGED" : current.state}`);
  if (current.state === "DENIED") return { state: "DENIED" };
  if (current.state !== "OK" || JSON.stringify(current.assignees) !== JSON.stringify(first.assignees))
    return { state: "ANSWER", text: "Данные исполнителей изменились или недоступны. Попробуйте позже." };
  if (answer.state !== "OPTIONS") return { state: "ANSWER", text: answer.text };
  if (!input.postId)
    return { state: "ANSWER", text: `Нашёл несколько исполнителей. Укажите Jira-логин: ${answer.candidates.map((candidate) => `${candidate.displayName} (jira:${candidate.login})`).join(", ")}.` };
  try {
    const id = await input.source.transaction((manager) => createDevMmLiveClarification(manager, input.env, {
      authorId: input.authorId,
      postId: input.postId!,
      principalId: input.principalId,
      kind: classification.operation === "COUNT" ? "ASSIGNED_COUNT" : "ASSIGNED_LIST",
      candidates: answer.candidates,
    }));
    if (!id) return { state: "DENIED" };
    return {
      state: "ANSWER",
      text: `Кого вы имеете в виду?\n${answer.candidates.map((candidate, index) => `${index + 1}. ${candidate.displayName} (jira:${candidate.login})`).join("\n")}\nОтветьте в ветке этого сообщения цифрой. Выбор действует 10 минут.`,
      clarification: { id, principalId: input.principalId, live: true },
    };
  } catch {
    return { state: "ANSWER", text: "Не удалось подготовить уточнение. Попробуйте позже." };
  }
}
