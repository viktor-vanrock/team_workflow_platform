import type { DataSource } from "typeorm";

import { devMmLoginInMessage, parseDevMmClassifierResponse } from "../hermes/dev-mm-classifier.ts";
import { formatDevMmLiveAssigneeAnswer } from "./dev-mm-live-assignee-answer.ts";
import { readDevMmLiveAssignees } from "./dev-mm-live-assignees.ts";
import { createDevMmLiveClarification } from "./dev-mm-live-clarifications.ts";

export async function answerDevMmLiveNamedAssignee(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  authorId: string;
  principalId: string;
  postId?: string;
  message: string;
  classification: unknown;
  threadOperation?: "COUNT" | "LIST" | "STATUSES";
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
  if (classification.intent !== "ASSIGNED_PERSON" && classification.intent !== "ASSIGNED_LOGIN") {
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
  if ((input.threadOperation ?? classification.operation) === "STATUSES")
    return { state: "ANSWER", text: `Нашёл несколько исполнителей. Укажите Jira-логин: ${answer.candidates.map((candidate) => `${candidate.displayName} (jira:${candidate.login})`).join(", ")}.` };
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
