import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { type DevMmTaskFacts, parseDevMmChatResponse } from "../hermes/dev-mm-chat.ts";
import { issueDevMmBindingChallenge } from "./dev-mm-binding-challenges.ts";
import { devMmBindingExpectedOrigin } from "./dev-mm-binding-origin.ts";
import type { DevMmPollAuthorization } from "./dev-mm-poll-authorization.ts";
import { deliverDevMmPoll, deliverDevMmPublic } from "./dev-mm-poll-delivery.ts";
import {
  devMmHermesFailure,
  logDevMmHermes,
  logDevMmPoll,
  logDevMmPollLoop,
} from "./dev-mm-poll-diagnostics.ts";
import { DevMmPollHttp, DevMmPollHttpError } from "./dev-mm-poll-http.ts";
import { readDevMmPollInput, readDevMmPollPage } from "./dev-mm-poll-page.ts";
import { devMmPollIntervalMs } from "./dev-mm-poll-policy.ts";
import { currentDevMmPollReadAuthority } from "./dev-mm-poll-read-authority.ts";
import {
  answerDevMmPollRequest,
  devMmClassifiedIntent,
  parseDevMmPollRequest,
  resolveDevMmAssigneeTarget,
} from "./dev-mm-poll-requests.ts";
import { DevMmPollStore } from "./dev-mm-poll-store.ts";

const unboundMessage = "Привязка вашего аккаунта не настроена. Обратитесь к администратору AWP.";
const privateQuestion =
  /(?:\b(?:jira|awp|issues?|tickets?|tasks?|requests?|assignee|project|status)\b|\b[A-Z][A-Z0-9_]*-\d+\b|задач|запрос|обращени|заявк|тикет|проект|статус|сотрудник|пользовател|коллег|исполнител|назначен|доступ|согласован|отмен[её]н)/iu;

export function createDevMmPollLoop(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  authorization: DevMmPollAuthorization;
  get: (path: string) => Promise<Response>;
  post: (path: string, body: unknown) => Promise<Response>;
  bindingOrigin?: string;
  classify?: (message: string) => Promise<unknown>;
  chat?: (message: string, task?: DevMmTaskFacts) => Promise<unknown>;
  readAssignee?: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<string | null>;
  readTask?: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<DevMmTaskFacts>;
  clock?: () => number;
}) {
  if (input.bindingOrigin !== undefined && input.bindingOrigin !== devMmBindingExpectedOrigin)
    throw new Error("DEV_MM_BINDING_ORIGIN_DENIED");
  const store = new DevMmPollStore(input.source, input.env);
  const http = new DevMmPollHttp(input.authorization, input.get, input.clock);
  const owner = randomUUID();
  const clock = input.clock ?? Date.now;
  let nextAt = 0;
  let stopped = false;
  let running = false;
  return {
    async run(): Promise<void> {
      if (stopped || running || clock() < nextAt) return;
      running = true;
      nextAt = clock() + devMmPollIntervalMs;
      let lease: Awaited<ReturnType<typeof store.acquire>> = null;
      let anchorMissing = false;
      let pauseMs = 0;
      try {
        lease = await store.acquire(owner);
        if (!lease) return;
        const fetchPage = async (page: number, perPage: number) => {
          await store.renew(lease!);
          return await http.page(page, perPage);
        };
        await store.renew(lease);
        await http.verifyBot();
        const page = await readDevMmPollPage({ lease, store, fetchPage });
        if (page === "ANCHOR_MISSING") {
          anchorMissing = true;
          stopped = true;
          logDevMmPoll("STOPPED", "ANCHOR_MISSING", 0);
          logDevMmPollLoop("STOPPED", "ANCHOR_MISSING");
          return;
        }
        await store.cleanup(lease);
        const item = await store.claim(lease);
        if (!item) return;
        logDevMmPoll("PICKED", "OK", 0);
        if (item.dmState !== "NOT_STARTED") {
          await store.finish(lease, item.postId, "AMBIGUOUS");
          logDevMmPoll("SKIPPED", "OTHER", 0);
          return;
        }
        const message = await readDevMmPollInput({ ...item, fetchPage });
        if (message === null) {
          await store.finish(lease, item.postId, "INPUT_UNAVAILABLE");
          logDevMmPoll("SKIPPED", "INPUT_UNAVAILABLE", 0);
          return;
        }
        let intent = parseDevMmPollRequest(message);
        let expectedPrincipalId: string | undefined;
        let chatAnswer: string | undefined;
        if (
          intent.kind === "UNKNOWN" &&
          message.length <= 2000 &&
          message.trim() &&
          input.env.AWP_ENVIRONMENT === "NON_PROD" &&
          input.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
          input.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED === "true" &&
          input.classify
        ) {
          const authority = await input.source.transaction((manager) =>
            currentDevMmPollReadAuthority(manager, input.env, item.authorId),
          );
          if (authority.state === "ALLOWED") {
            expectedPrincipalId = authority.principalId;
            try {
              const classification = await input.classify(message);
              logDevMmHermes(
                "CLASSIFIER",
                classification === "GENERAL"
                  ? "GENERAL"
                  : classification === "UNKNOWN"
                    ? "UNKNOWN"
                    : "OTHER_INTENT",
              );
              intent = devMmClassifiedIntent(message, classification);
              if (
                classification === "GENERAL" &&
                input.env.AWP_DEV_HERMES_MM_CHAT_ENABLED === "true" &&
                input.chat
              ) {
                try {
                  chatAnswer = `Ответ Hermes без доступа к Jira и данным задач:\n${parseDevMmChatResponse(await input.chat(message)).answer}`;
                  logDevMmHermes("CHAT", "OK");
                } catch (error) {
                  logDevMmHermes("CHAT", devMmHermesFailure(error));
                  chatAnswer = undefined;
                }
              } else if (classification === "GENERAL") {
                logDevMmHermes("CHAT", "DISABLED");
              }
            } catch (error) {
              logDevMmHermes("CLASSIFIER", devMmHermesFailure(error));
              intent = { kind: "UNKNOWN" };
            }
          }
        } else if (
          intent.kind === "UNKNOWN" &&
          (input.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED !== "true" || !input.classify)
        ) {
          logDevMmHermes("CLASSIFIER", "DISABLED");
        }
        let answer = await input.source.transaction((manager) =>
          answerDevMmPollRequest(
            manager,
            input.env,
            item.authorId,
            message,
            intent,
            expectedPrincipalId,
          ),
        );
        if (
          (intent.kind === "STATUS" ||
            intent.kind === "TASK_DETAILS" ||
            intent.kind === "TASK_ASSIGNEE") &&
          answer.state === "ANSWER" &&
          input.env.AWP_ENVIRONMENT === "NON_PROD" &&
          input.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
          input.readTask
        ) {
          const key = intent.key;
          const target = await input.source.transaction((manager) =>
            resolveDevMmAssigneeTarget(manager, input.env, item.authorId, key),
          );
          if (target.state === "NOT_FOUND") {
            answer = { state: "ANSWER", text: "Запрос не найден или недоступен." };
          } else if (
            target.state !== "ALLOWED" ||
            (expectedPrincipalId && target.principalId !== expectedPrincipalId)
          ) {
            answer = { state: "DENIED" };
          } else {
            const stillAllowed = async () => {
              const current = await input.source.transaction((manager) =>
                resolveDevMmAssigneeTarget(manager, input.env, item.authorId, key),
              );
              return (
                current.state === "ALLOWED" &&
                current.principalId === target.principalId &&
                current.binding_id === target.binding_id &&
                current.connection_header_id === target.connection_header_id &&
                current.external_entity_id === target.external_entity_id
              );
            };
            try {
              await store.renew(lease);
              const task = await input.readTask({
                connectionId: target.connection_header_id,
                externalEntityId: target.external_entity_id,
              });
              if (!(await stillAllowed())) {
                answer = { state: "DENIED" };
              } else {
                const safe = (value: string) => value.replace(/[@`*_~[\]\\<>!#|]/gu, "");
                let text =
                  intent.kind === "STATUS"
                    ? `${task.key} — ${safe(task.title)}: ${safe(task.status)}.`
                    : intent.kind === "TASK_ASSIGNEE"
                      ? `${task.key}: ${task.assignee ? `исполнитель Jira — ${safe(task.assignee)}` : "исполнитель не назначен"}.`
                      : `${task.key} — ${safe(task.title)}. Описание: ${task.description ? safe(task.description) : "не указано"}.`;
                if (
                  input.env.AWP_ENVIRONMENT === "NON_PROD" &&
                  input.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
                  input.env.AWP_DEV_HERMES_MM_CHAT_ENABLED === "true" &&
                  input.chat
                ) {
                  try {
                    text = parseDevMmChatResponse(await input.chat(message, task)).answer;
                    logDevMmHermes("CHAT", "OK");
                  } catch (error) {
                    logDevMmHermes("CHAT", devMmHermesFailure(error));
                  }
                }
                answer = (await stillAllowed()) ? { state: "ANSWER", text } : { state: "DENIED" };
              }
            } catch {
              answer = {
                state: "ANSWER",
                text: "Не удалось получить данные задачи. Попробуйте позже.",
              };
            }
          }
        }
        if (intent.kind === "TASK_ASSIGNEE" && answer.state === "ANSWER" && !input.readTask) {
          const key = intent.key;
          const target = await input.source.transaction((manager) =>
            resolveDevMmAssigneeTarget(manager, input.env, item.authorId, key),
          );
          if (
            target.state === "DENIED" ||
            target.state === "UNBOUND" ||
            (target.state === "ALLOWED" &&
              expectedPrincipalId &&
              target.principalId !== expectedPrincipalId)
          ) {
            answer = { state: "DENIED" };
          } else if (target.state === "NOT_FOUND") {
            answer = { state: "ANSWER", text: "Запрос не найден или недоступен." };
          } else if (input.readAssignee) {
            try {
              await store.renew(lease);
              const assignee = await input.readAssignee({
                connectionId: target.connection_header_id,
                externalEntityId: target.external_entity_id,
              });
              const current = await input.source.transaction((manager) =>
                resolveDevMmAssigneeTarget(manager, input.env, item.authorId, key),
              );
              if (
                current.state !== "ALLOWED" ||
                current.principalId !== target.principalId ||
                current.binding_id !== target.binding_id ||
                current.connection_header_id !== target.connection_header_id ||
                current.external_entity_id !== target.external_entity_id
              ) {
                answer = { state: "DENIED" };
              } else {
                const safeName = assignee
                  ?.replace(/[\p{C}\p{Z}\s]+/gu, " ")
                  .replace(/[@`*_~[\]\\<>!#|]/gu, "")
                  .trim();
                if (assignee !== null && (!safeName || safeName.length > 128))
                  throw new Error("ASSIGNEE_INVALID");
                answer = {
                  state: "ANSWER",
                  text:
                    assignee === null
                      ? `${key}: исполнитель не назначен.`
                      : `${key}: исполнитель Jira — ${safeName}.`,
                };
              }
            } catch {
              answer = {
                state: "ANSWER",
                text: "Не удалось получить данные об исполнителе. Попробуйте позже.",
              };
            }
          }
        }
        if (answer.state === "DENIED") {
          await store.finish(lease, item.postId, "DENIED");
          logDevMmPoll("SKIPPED", "AUTH_DENIED", 0);
          return;
        }
        const delivered =
          chatAnswer &&
          answer.state === "ANSWER" &&
          !privateQuestion.test(message.replace(/@awp-bot\b/giu, ""))
            ? await deliverDevMmPublic({
                store,
                lease,
                authorization: input.authorization,
                postId: item.postId,
                text: chatAnswer,
                post: input.post,
                clock,
              })
            : await deliverDevMmPoll({
                store,
                lease,
                authorization: input.authorization,
                postId: item.postId,
                authorId: item.authorId,
                text:
                  answer.state !== "UNBOUND"
                    ? (chatAnswer ?? answer.text!)
                    : input.bindingOrigin && input.env.AWP_DEV_HERMES_MM_BINDING_ENABLED === "true"
                      ? async () => {
                          const credentials = await issueDevMmBindingChallenge(
                            input.source,
                            input.env,
                            item.authorId,
                          );
                          return credentials
                            ? `Привяжите аккаунт AWP: ${input.bindingOrigin}/dev/mm-binding#token=${credentials.token}\nКод: ${credentials.code}\nСсылка и код действуют 10 минут. Никому их не передавайте.`
                            : unboundMessage;
                        }
                      : unboundMessage,
                bound: answer.state === "ANSWER",
                post: input.post,
                clock,
              });
        if (delivered.retryAfterMs) {
          nextAt = clock() + delivered.retryAfterMs;
          if (delivered.httpStatus === 429) pauseMs = delivered.retryAfterMs;
        }
        const code =
          delivered.code === "DELIVERED"
            ? "OK"
            : delivered.code === "AMBIGUOUS"
              ? "OTHER"
              : delivered.code;
        logDevMmPoll(
          delivered.code === "DELIVERED" ? "DELIVERED" : "FAILED",
          code,
          delivered.httpStatus,
        );
      } catch (error) {
        const code =
          error instanceof DevMmPollHttpError
            ? error.code
            : error instanceof Error && error.message === "DEV_MM_POLL_LEASE_LOST"
              ? "LEASE_LOST"
              : error instanceof Error &&
                  (error.name === "TimeoutError" ||
                    error.name === "AbortError" ||
                    ("category" in error && error.category === "TIMEOUT"))
                ? "TIMEOUT"
                : "OTHER";
        if (error instanceof DevMmPollHttpError && error.retryAfterMs) {
          nextAt = clock() + error.retryAfterMs;
          pauseMs = error.retryAfterMs;
        }
        logDevMmPoll("FAILED", code, error instanceof DevMmPollHttpError ? error.httpStatus : 0);
      } finally {
        if (lease && !anchorMissing) {
          try {
            await store.pause(lease, Math.max(devMmPollIntervalMs, pauseMs));
          } catch {
            logDevMmPoll("FAILED", "LEASE_LOST", 0);
          }
        }
        running = false;
      }
    },
  };
}
