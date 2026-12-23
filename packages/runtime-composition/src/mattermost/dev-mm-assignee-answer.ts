import type { DataSource } from "typeorm";

import { parseDevMmClassifierResponse } from "../hermes/dev-mm-classifier.ts";
import {
  hasDevMmCompleteAssigneeCoverage,
  matchDevMmAssigneeCandidates,
  readDevMmAssigneeCandidates,
  suggestDevMmAssigneeCandidates,
} from "./dev-mm-assignee-candidates.ts";
import { createDevMmClarification } from "./dev-mm-clarifications.ts";
import { answerDevMmPollRequest, type DevMmPollIntent } from "./dev-mm-poll-requests.ts";

type IdentityReader = (target: {
  connectionId: string;
  externalEntityId: string;
}) => Promise<{ login: string; displayName: string | null } | null>;

export async function answerDevMmNamedAssignee(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  authorId: string;
  principalId: string;
  message: string;
  postId?: string;
  classification: unknown;
  readIdentity: IdentityReader;
}): Promise<
  | { state: "ANSWER"; text: string; clarification?: { id: string; principalId: string } }
  | { state: "DENIED" }
  | null
> {
  let classification: ReturnType<typeof parseDevMmClassifierResponse>;
  try {
    classification = parseDevMmClassifierResponse(input.classification);
  } catch {
    return null;
  }
  if (
    classification.intent !== "ASSIGNED_PERSON" ||
    !/задач|обращени|запрос/iu.test(input.message) ||
    /\b[A-Z][A-Z0-9_]*-\d+\b/iu.test(input.message) ||
    (classification.operation === "COUNT") !== /сколько|число|количество/iu.test(input.message)
  )
    return null;
  const load = async () =>
    await readDevMmAssigneeCandidates({
      source: input.source,
      env: input.env,
      authorId: input.authorId,
      readIdentity: input.readIdentity,
    });
  const initial = await load();
  if (initial.state === "DENIED") return { state: "DENIED" };
  if (initial.state !== "OK")
    return {
      state: "ANSWER",
      text: "Не удалось надёжно определить исполнителя. Укажите Jira-логин в формате jira:login.",
    };
  if (initial.principalId !== input.principalId) return { state: "DENIED" };
  const matches = matchDevMmAssigneeCandidates(
    input.message,
    classification.name,
    initial.candidates,
  );
  const shortName = classification.name.split(" ").length < 2;
  const suggestions = shortName
    ? suggestDevMmAssigneeCandidates(input.message, classification.name, initial.candidates)
    : matches;
  const uniqueShortName =
    shortName && suggestions.length === 1 && (await hasDevMmCompleteAssigneeCoverage(input));
  if ((!shortName && matches.length !== 1) || (shortName && !uniqueShortName)) {
    if (suggestions.length) {
      const current = await load();
      if (
        current.state !== "OK" ||
        current.principalId !== input.principalId ||
        JSON.stringify(current.candidates) !== JSON.stringify(initial.candidates)
      )
        return { state: "DENIED" };
      if (input.postId && suggestions.length >= 2) {
        try {
          const id = await input.source.transaction((manager) =>
            createDevMmClarification(manager, input.env, {
              authorId: input.authorId,
              postId: input.postId!,
              principalId: input.principalId,
              kind: classification.operation === "COUNT" ? "ASSIGNED_COUNT" : "ASSIGNED_LIST",
              candidateBindingIds: suggestions.map((candidate) => candidate.bindingId),
            }),
          );
          if (id)
            return {
              state: "ANSWER",
              text: `Кого вы имеете в виду?\n${suggestions
                .map(
                  (candidate, index) =>
                    `${index + 1}. ${candidate.displayName} (jira:${candidate.login})`,
                )
                .join("\n")}\nОтветьте в ветке этого сообщения цифрой. Выбор действует 10 минут.`,
              clarification: { id, principalId: input.principalId },
            };
        } catch {
          return {
            state: "ANSWER",
            text: "Не удалось подготовить уточнение. Повторите запрос позже.",
          };
        }
        return { state: "DENIED" };
      }
      const prefix = classification.operation === "COUNT" ? "сколько задач" : "покажи задачи";
      return {
        state: "ANSWER",
        text: `Возможно, вы имели в виду одного из подтверждённых исполнителей AWP:\n${suggestions
          .map((candidate) => `- ${candidate.displayName} (jira:${candidate.login})`)
          .join(
            "\n",
          )}\nНапишите в канале новый запрос, например: @awp-bot ${prefix} исполнителя jira:${suggestions[0]!.login}.`,
      };
    }
    return {
      state: "ANSWER",
      text: "Не нашёл совпадений среди подтверждённых исполнителей AWP. Поиск может быть неполным; попробуйте указать Jira-логин.",
    };
  }
  const candidate = (uniqueShortName ? suggestions : matches)[0]!;
  const intent: DevMmPollIntent = {
    kind: "ASSIGNED_TASKS",
    target: "JIRA_BINDING",
    bindingId: candidate.bindingId,
    count: classification.operation === "COUNT",
  };
  const getAnswer = async () =>
    await input.source.transaction((manager) =>
      answerDevMmPollRequest(
        manager,
        input.env,
        input.authorId,
        input.message,
        intent,
        input.principalId,
      ),
    );
  const first = await getAnswer();
  if (first.state !== "ANSWER" || !first.text) return { state: "DENIED" };
  const current = await load();
  if (
    current.state !== "OK" ||
    current.principalId !== input.principalId ||
    JSON.stringify(current.candidates) !== JSON.stringify(initial.candidates)
  )
    return { state: "DENIED" };
  if (
    uniqueShortName &&
    !(await hasDevMmCompleteAssigneeCoverage(input))
  )
    return { state: "DENIED" };
  const last = await getAnswer();
  if (last.state !== "ANSWER" || last.text !== first.text) return { state: "DENIED" };
  return {
    state: "ANSWER",
    text: `По подтверждённой привязке Jira ${candidate.login}: ${last.text}`,
  };
}
