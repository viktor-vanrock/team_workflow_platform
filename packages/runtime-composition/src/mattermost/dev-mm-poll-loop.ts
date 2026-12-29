import { createHash, randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import type { DevMmAgentModel } from "../hermes/dev-mm-agent.ts";
import {
  type DevMmListFacts,
  type DevMmTaskFacts,
  parseDevMmChatResponse,
  parseDevMmListChatResponse,
} from "../hermes/dev-mm-chat.ts";
import { type DevMmDirectMessage, type DevMmDirectPlan, type DevMmThreadAction, type DevMmThreadPlan, parseDevMmContextClassification, parseDevMmThreadPlan } from "../hermes/dev-mm-tool-plan.ts";
import type { createDevMmLabelledSearch } from "../jira/dev-mm-labelled-search.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { devMattermostChannelId } from "./dev-mattermost-policy.ts";
import { createDevMmPreparedAgentBridge, type DevMmAgentReadEvidence } from "./dev-mm-agent-bridge.ts";
import { interpretDevMmAssignConfirmation } from "./dev-mm-assign-confirmation.ts";
import type { createDevMmAssignContext } from "./dev-mm-assign-context.ts";
import { deliverDevMmAssignResult } from "./dev-mm-assign-result-delivery.ts";
import { DevMmAssignResultStore } from "./dev-mm-assign-result-store.ts";
import { answerDevMmNamedAssignee } from "./dev-mm-assignee-answer.ts";
import { issueDevMmBindingChallenge } from "./dev-mm-binding-challenges.ts";
import { devMmBindingExpectedOrigin } from "./dev-mm-binding-origin.ts";
import type { openDevMmClarificationHttp } from "./dev-mm-clarification-http.ts";
import { processDevMmClarification } from "./dev-mm-clarification-loop.ts";
import { isDevMmClarificationPromptAllowed } from "./dev-mm-clarifications.ts";
import { processDevMmCreateConfirmation } from "./dev-mm-create-confirmation-flow.ts";
import { prepareDevMmCreatePresentation } from "./dev-mm-create-presentation.ts";
import { deliverDevMmCreateResult } from "./dev-mm-create-result-delivery.ts";
import { runDevMmCreateThreadAgent } from "./dev-mm-create-thread-agent.ts";
import { readDevMmCreateThreadPreview, verifyDevMmCreateThreadPreview } from "./dev-mm-create-thread-confirmation.ts";
import { isDevMmCreateThreadTurn } from "./dev-mm-create-thread-route.ts";
import { processDevMmDirect } from "./dev-mm-direct-loop.ts";
import { pollDevMmDirectChannel } from "./dev-mm-direct-poll.ts";
import { answerDevMmLiveNamedAssignee } from "./dev-mm-live-assignee-flow.ts";
import { isDevMmLiveClarificationPromptAllowed } from "./dev-mm-live-clarifications.ts";
import { type DevMmPollAuthorization, devMmPollThreadMessage } from "./dev-mm-poll-authorization.ts";
import { deliverDevMmPoll, deliverDevMmPublic } from "./dev-mm-poll-delivery.ts";
import {
  devMmAgentFailure,
  devMmHermesFailure,
  logDevMmHermes,
  logDevMmPoll,
  logDevMmPollLoop,
} from "./dev-mm-poll-diagnostics.ts";
import { DevMmPollHttp, DevMmPollHttpError } from "./dev-mm-poll-http.ts";
import { isDevMmPollThreadRootAvailable, readDevMmPollDeliveryRoot, readDevMmPollInput, readDevMmPollPage, readDevMmPollThreadHistory, readDevMmPollThreadPublicDialogue, readDevMmPollThreadRoot, readDevMmPollVerifiedSource } from "./dev-mm-poll-page.ts";
import { devMmPollBoundRateSeconds, devMmPollIntervalMs } from "./dev-mm-poll-policy.ts";
import { currentDevMmPollAssignAuthority, currentDevMmPollCreateAuthority, currentDevMmPollReadAuthority } from "./dev-mm-poll-read-authority.ts";
import {
  answerDevMmPollRequest,
  devMmClassifiedIntent,
  parseDevMmPollRequest,
  resolveDevMmAssigneeTarget,
} from "./dev-mm-poll-requests.ts";
import { type DevMmAgentEvidence, DevMmPollStore } from "./dev-mm-poll-store.ts";
import { answerDevMmThread } from "./dev-mm-thread-answer.ts";
import { readDevMmThreadPrivateReplies } from "./dev-mm-thread-context.ts";
import { verifyDevMmThreadReplies } from "./dev-mm-thread-verified-replies.ts";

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
  agentModel?: DevMmAgentModel;
  agentSearch?: Parameters<typeof createDevMmLabelledSearch>[0]["search"];
  createContext?: Parameters<typeof processDevMmDirect>[0]["createContext"];
  assignContext?: (context: { authorId: string; principalId: string; channelId: string; rootId: string;
    fetchPage: (page: number, perPage: number) => Promise<unknown>; renew: () => Promise<void> }) => ReturnType<typeof createDevMmAssignContext>;
  deliverCreateResults?: boolean;
  deliverAssignResults?: boolean;
  classify?: (message: string) => Promise<unknown>;
  planThread?: (rootMessage: string, message: string, history: string[], dialogue?: DevMmDirectMessage[]) => Promise<DevMmThreadAction | DevMmThreadPlan>;
  planDirect?: (history: DevMmDirectMessage[]) => Promise<DevMmDirectPlan>;
  toolPlan?: boolean;
  chat?: (message: string, task?: DevMmTaskFacts, list?: DevMmListFacts) => Promise<unknown>;
  readAssignee?: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<string | null>;
  readAssigneeIdentity?: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<{ login: string; displayName: string | null } | null>;
  readTask?: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<DevMmTaskFacts>;
  openClarification?: (target: {
    authorId: string;
    principalId: string;
    clarificationId: string;
    channelId: string;
    promptPostId: string;
  }) => ReturnType<typeof openDevMmClarificationHttp>;
  openDirect?: (target: {
    authorId: string;
    principalId: string;
    channelId: string;
  }) => ReturnType<typeof openDevMmClarificationHttp>;
  clock?: () => number;
}) {
  if (input.bindingOrigin !== undefined && input.bindingOrigin !== devMmBindingExpectedOrigin)
    throw new Error("DEV_MM_BINDING_ORIGIN_DENIED");
  const store = new DevMmPollStore(input.source, input.env);
  const assignResults = input.deliverAssignResults ? new DevMmAssignResultStore(input.source, input.env) : undefined;
  const http = new DevMmPollHttp(input.authorization, input.get, input.clock);
  const owner = randomUUID();
  const clock = input.clock ?? Date.now;
  let nextAt = 0;
  let stopped = false;
  let running = false;
  let resultCursor: string | null = null;
  let nextResultAt = 0;
  let assignResultCursor: string | null = null;
  let nextAssignResultAt = 0;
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
        if (input.openClarification) await store.recoverClarifications(lease);
        if (input.openDirect && input.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED === "true") await store.recoverDirectInbox(lease);
        if (input.openClarification) {
          const pending = await store.nextClarification(lease);
          if (pending) {
            pauseMs = await processDevMmClarification({
              source: input.source,
              env: input.env,
              store,
              lease,
              authorization: input.authorization,
              target: pending,
              open: input.openClarification,
              post: input.post,
              ...(input.readAssigneeIdentity ? { readIdentity: input.readAssigneeIdentity } : {}),
              ...(input.openDirect && input.planDirect && input.readAssigneeIdentity && input.toolPlan &&
                input.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED === "true" ? { directContext: true } : {}),
              ...(input.toolPlan && input.env.AWP_DEV_HERMES_MM_CHAT_ENABLED === "true" && input.chat
                ? { chat: input.chat }
                : {}),
              clock,
            });
            if (pauseMs) {
              nextAt = clock() + pauseMs;
              return;
            }
          }
        }
        const fetchPage = async (page: number, perPage: number) => {
          await store.renew(lease!);
          return await http.page(page, perPage);
        };
        await store.renew(lease);
        await http.verifyBot();
        if (input.deliverCreateResults && clock() >= nextResultAt) {
          const result = await store.nextCreateResult(lease, resultCursor);
          resultCursor = result?.id ?? null;
          if (result) {
            nextResultAt = clock() + devMmPollBoundRateSeconds * 1_000;
            const outcome = await deliverDevMmCreateResult({ store, lease, result, authorization: input.authorization, post: input.post, fetchPublicPage: fetchPage });
            console.log(`DEV_MM_CREATE_RESULT code=${outcome}`);
          }
        }
        if (assignResults && clock() >= nextAssignResultAt) {
          const result = await assignResults.next(lease, assignResultCursor);
          assignResultCursor = result?.id ?? null;
          if (result) {
            nextAssignResultAt = clock() + devMmPollBoundRateSeconds * 1_000;
            const outcome = await deliverDevMmAssignResult({ store: assignResults, poll: store, lease, result,
              authorization: input.authorization, post: input.post, fetchPage });
            console.log(`DEV_MM_ASSIGN_RESULT code=${outcome}`);
          }
        }
        if (input.openDirect && input.planDirect && input.classify && input.readAssigneeIdentity && input.toolPlan &&
          input.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED === "true") {
          await store.cleanupDirect(lease);
          try {
            await pollDevMmDirectChannel({ store, lease, open: input.openDirect });
          } catch (error) {
            if (error instanceof DevMmPollHttpError && error.retryAfterMs) {
              pauseMs = error.retryAfterMs;
              nextAt = clock() + pauseMs;
              return;
            }
            logDevMmPoll("FAILED", "OTHER", 0);
          }
          const direct = await store.claimDirect(lease);
          if (direct) {
            pauseMs = await processDevMmDirect({
              source: input.source, env: input.env, store, lease, item: direct, authorization: input.authorization,
              open: input.openDirect, fetchPublicPage: fetchPage, classify: input.classify, planDirect: input.planDirect,
              readIdentity: input.readAssigneeIdentity, ...(input.readTask ? { readTask: input.readTask } : {}),
              ...(input.agentModel ? { agentModel: input.agentModel } : {}),
              ...(input.agentSearch ? { agentSearch: input.agentSearch } : {}),
              ...(input.createContext ? { createContext: input.createContext } : {}),
              post: input.post, clock,
            });
            if (pauseMs) {
              nextAt = clock() + pauseMs;
              return;
            }
          }
        }
        const readSession = async (rootId: string, authorId: string) => {
          const session = await store.readCreateThreadSession(lease!, rootId, authorId);
          if (!session) return null;
          const source = await readDevMmPollVerifiedSource({ postId: session.sourcePostId, authorId, fetchPage, allowUnmentioned: true });
          if (!source || (source.rootId || source.postId) !== rootId ||
            createHash("sha256").update(source.message).digest("hex") !== session.sourceMessageDigest ||
            !(await isDevMmPollThreadRootAvailable({ rootId, fetchPage })) ||
            !(await verifyDevMmCreateThreadPreview({ channelId: devMattermostChannelId, rootId,
            previewPostId: session.botPostId, previewDigest: session.botMessageDigest, fetchPage }))) return null;
          return session;
        };
        const readAssignSession = async (rootId: string, authorId: string) => {
          if (!input.assignContext || !input.agentModel) return null;
          const row = await input.source.transaction(async (manager) => {
            const authority = await currentDevMmPollAssignAuthority(manager, input.env, authorId, ["INTERNAL"]);
            if (authority.state !== "ALLOWED") return null;
            const rows = await manager.query(`SELECT source_post_id,preview_post_id,preview_digest FROM dev_mm_assign_drafts
              WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND root_post_id=$4
              AND author_mm_user_id=$5 AND principal_id=$6 AND state='PRESENTED' AND expires_at>clock_timestamp()
              ORDER BY created_at DESC LIMIT 2`, [devQaWorkspaceId, devQaProjectId, devMattermostChannelId,
              rootId, authorId, authority.principalId]) as { source_post_id: string; preview_post_id: string; preview_digest: string }[];
            return rows.length === 1 ? rows[0]! : null;
          });
          if (!row) return null;
          const source = await readDevMmPollVerifiedSource({ postId: row.source_post_id, authorId, fetchPage, allowUnmentioned: true });
          if (!source || (source.rootId || source.postId) !== rootId ||
            !(await isDevMmPollThreadRootAvailable({ rootId, fetchPage })) ||
            !(await verifyDevMmCreateThreadPreview({ channelId: devMattermostChannelId, rootId,
              previewPostId: row.preview_post_id, previewDigest: row.preview_digest, fetchPage }))) return null;
          return row;
        };
        const page = await readDevMmPollPage({ lease, store, fetchPage,
          ...((input.createContext || input.assignContext) && input.agentModel ? { acceptThreadReply: async (post: { rootId: string; authorId: string }) =>
            !!(await readSession(post.rootId, post.authorId)) || !!(await readAssignSession(post.rootId, post.authorId)) } : {}) });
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
        const addressedMessage = await readDevMmPollInput({ ...item, fetchPage });
        const unmentionedSource = addressedMessage === null && (input.createContext || input.assignContext) && input.agentModel
          ? await readDevMmPollVerifiedSource({ ...item, fetchPage, allowUnmentioned: true }) : null;
        const activeSession = unmentionedSource?.rootId ? await readSession(unmentionedSource.rootId, item.authorId) : null;
        const activeAssignSession = unmentionedSource?.rootId ? await readAssignSession(unmentionedSource.rootId, item.authorId) : null;
        const message = addressedMessage ?? (activeSession || activeAssignSession ? unmentionedSource?.message : null) ?? null;
        if (message === null) {
          await store.finish(lease, item.postId, "INPUT_UNAVAILABLE");
          logDevMmPoll("SKIPPED", "INPUT_UNAVAILABLE", 0);
          return;
        }
        const unmentioned = addressedMessage === null;
        const readDeliveryRoot = async () => await readDevMmPollDeliveryRoot({ ...item, message, fetchPage, allowUnmentioned: unmentioned });
        const deliveryRoot = await readDeliveryRoot();
        if (!deliveryRoot) {
          await store.finish(lease, item.postId, "INPUT_UNAVAILABLE");
          logDevMmPoll("SKIPPED", "INPUT_UNAVAILABLE", 0);
          return;
        }
        if (input.env.AWP_ENVIRONMENT === "NON_PROD" && input.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
          input.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED === "true" && input.env.AWP_DEV_HERMES_MM_AGENT_ENABLED === "true") {
          const authority = await input.source.transaction((manager) => currentDevMmPollReadAuthority(manager, input.env, item.authorId, ["INTERNAL"]));
          if (authority.state !== "ALLOWED") {
            await store.finish(lease, item.postId, "DENIED");
            logDevMmPoll("SKIPPED", "AUTH_DENIED", 0);
            return;
          }
          const principalId = authority.principalId;
          const authorize = async () => {
            const current = await input.source.transaction((manager) => currentDevMmPollReadAuthority(manager, input.env, item.authorId, ["INTERNAL"]));
            return current.state === "ALLOWED" && current.principalId === principalId;
          };
          if (input.assignContext && input.agentModel) {
            const assignAuthority = await input.source.transaction((manager) =>
              currentDevMmPollAssignAuthority(manager, input.env, item.authorId, ["INTERNAL"]));
            if (assignAuthority.state === "ALLOWED" && assignAuthority.principalId === principalId) {
              const authorizeAssign = async () => {
                const current = await input.source.transaction((manager) =>
                  currentDevMmPollAssignAuthority(manager, input.env, item.authorId, ["INTERNAL"]));
                return current.state === "ALLOWED" && current.principalId === principalId;
              };
              const assignment = input.assignContext({ authorId: item.authorId, principalId,
                channelId: devMattermostChannelId, rootId: deliveryRoot, fetchPage,
                renew: async () => await store.renew(lease!) });
              if (interpretDevMmAssignConfirmation(message) === "CONFIRM") {
                const confirmed = await assignment.confirm(item.postId);
                if (confirmed.state === "CONFIRMED") {
                  await deliverDevMmPublic({ store, lease, authorization: input.authorization, postId: item.postId,
                    threadRootId: deliveryRoot, text: "Подтверждение получено. Изменение исполнителя поставлено в очередь.",
                    beforeThreadSend: async () => await authorizeAssign() && await readDeliveryRoot() === deliveryRoot,
                    post: input.post, clock });
                  return;
                }
              }
              if (/\bRNDB2C-[1-9][0-9]*\b/iu.test(message) &&
                /(?:назнач|исполнител|перекин|переда|смен|измен|assign)/iu.test(message)) {
                try {
                  const readAssignMessages = async () => {
                    const messages: { role: "user"; content: string }[] = [];
                    if (deliveryRoot !== item.postId && /(?<!\p{L})(?:него|неё|нее|его|её|ее)(?!\p{L})/iu.test(message)) {
                      const root = await readDevMmPollVerifiedSource({ postId: deliveryRoot, authorId: item.authorId, fetchPage });
                      const history = await readDevMmPollThreadHistory({ postId: item.postId, rootId: deliveryRoot,
                        authorId: item.authorId, fetchPage });
                      for (const entry of [...(root ? [root] : []), ...history]) {
                        if (await store.hasDeliveredThreadRoot(lease!, entry.postId, item.authorId, true))
                          messages.push({ role: "user", content: entry.message });
                      }
                    }
                    messages.push({ role: "user", content: message });
                    while (messages.length > 1 && (messages.length > 30 || Buffer.byteLength(JSON.stringify(messages), "utf8") > 12000))
                      messages.shift();
                    return messages;
                  };
                  const assignMessages = await readAssignMessages();
                  const prepared = await assignment.prepare({ messages: assignMessages,
                    sourcePostId: item.postId, expiresAt: new Date(clock() + 600_000) });
                  if (prepared.state !== "NO_INTENT") {
                    const text = prepared.state === "PREVIEW" ? prepared.presentation.text :
                      prepared.state === "ISSUE_NOT_FOUND" ? "Задача не найдена или недоступна." :
                      prepared.state === "ASSIGNEE_NOT_FOUND" ? "Исполнитель не найден." :
                      prepared.state === "AMBIGUOUS" ? "Найдено несколько исполнителей. Уточните логин." :
                      prepared.state === "ASSIGNEE_UNAVAILABLE" ? "Не удалось подтвердить аккаунт исполнителя в Jira." :
                      prepared.state === "ALREADY_ASSIGNED" ? "Этот исполнитель уже назначен." :
                      "Данные задачи изменились. Повторите запрос.";
                    await deliverDevMmPublic({ store, lease, authorization: input.authorization, postId: item.postId,
                      threadRootId: deliveryRoot, text, post: input.post, clock,
                      beforeThreadSend: async () => await authorizeAssign() && await readDeliveryRoot() === deliveryRoot &&
                        JSON.stringify(await readAssignMessages()) === JSON.stringify(assignMessages) &&
                        (prepared.state !== "PREVIEW" || await prepared.presentation.beforeSend()),
                      ...(prepared.state === "PREVIEW" ? { onDeliveredThreadPost: prepared.presentation.onDeliveredPost } : {}) });
                    return;
                  }
                } catch (error) {
                  console.log(`DEV_MM_AGENT stage=ASSIGN_THREAD code=${devMmAgentFailure(error)}`);
                  await deliverDevMmPublic({ store, lease, authorization: input.authorization, postId: item.postId,
                    threadRootId: deliveryRoot, text: "Не удалось подготовить изменение исполнителя. Попробуйте позже.",
                    beforeThreadSend: async () => await authorizeAssign() && await readDeliveryRoot() === deliveryRoot,
                    post: input.post, clock });
                  return;
                }
              }
            }
          }
          if (input.assignContext && interpretDevMmAssignConfirmation(message) === "CONFIRM") {
            await deliverDevMmPublic({ store, lease, authorization: input.authorization, postId: item.postId,
              threadRootId: deliveryRoot, text: "Не удалось подтвердить изменение исполнителя. Повторите запрос.",
              beforeThreadSend: async () => await authorize() && await readDeliveryRoot() === deliveryRoot,
              post: input.post, clock });
            return;
          }
          if (input.createContext && input.agentModel) {
            const createAuthority = await input.source.transaction((manager) =>
              currentDevMmPollCreateAuthority(manager, input.env, item.authorId, ["INTERNAL"]));
            if (createAuthority.state === "ALLOWED" && createAuthority.principalId === principalId) {
              if (!(await isDevMmPollThreadRootAvailable({ rootId: deliveryRoot, fetchPage }))) {
                await store.finish(lease, item.postId, "INPUT_UNAVAILABLE");
                return;
              }
              const authorizeCreate = async () => {
                const current = await input.source.transaction((manager) =>
                  currentDevMmPollCreateAuthority(manager, input.env, item.authorId, ["INTERNAL"]));
                return current.state === "ALLOWED" && current.principalId === principalId;
              };
              const creation = input.createContext({ authorId: item.authorId, principalId, channelId: devMattermostChannelId,
                threadRootId: deliveryRoot, fetchPage, renew: async () => await store.renew(lease!) });
              const confirmed = await processDevMmCreateConfirmation({ channelId: devMattermostChannelId,
                authorId: item.authorId, postId: item.postId, threadRootId: deliveryRoot, fetchPage,
                store: creation.store, enqueue: creation.enqueue });
              if (confirmed.state === "QUEUED") {
                await store.closeCreateThreadSession(lease, deliveryRoot, item.authorId, principalId);
                await deliverDevMmPublic({ store, lease, authorization: input.authorization, postId: item.postId,
                  threadRootId: deliveryRoot, text: "Подтверждение получено. Создание задачи поставлено в очередь.",
                  beforeThreadSend: async () => await authorizeCreate() && await readDeliveryRoot() === deliveryRoot, post: input.post, clock });
                return;
              }
              const readCreateMessages = async () => {
                const current = await readDevMmPollVerifiedSource({ postId: item.postId, authorId: item.authorId, fetchPage, allowUnmentioned: unmentioned });
                if (!current || (current.rootId || current.postId) !== deliveryRoot || current.message !== message)
                  throw new Error("DEV_MM_CREATE_THREAD_CONTEXT_CHANGED");
                const messages: { role: "user" | "assistant"; content: string }[] = [];
                const observed: string[] = [];
                const appendTurn = async (entry: { postId: string; message: string }) => {
                  const turn = await store.readCreateThreadTurn(lease!, { rootId: deliveryRoot, authorId: item.authorId,
                    principalId, sourcePostId: entry.postId, sourceText: entry.message });
                  if (!turn) {
                    if (await store.hasDeliveredThreadRoot(lease!, entry.postId, item.authorId, true))
                      messages.push({ role: "user", content: entry.message });
                    return;
                  }
                  const answer = await readDevMmCreateThreadPreview({ channelId: devMattermostChannelId, rootId: deliveryRoot,
                    previewPostId: turn.botPostId, previewDigest: turn.botMessageDigest, fetchPage });
                  if (answer === null) throw new Error("DEV_MM_CREATE_THREAD_CONTEXT_CHANGED");
                  observed.push(entry.postId);
                  messages.push({ role: "user", content: entry.message }, { role: "assistant", content: answer });
                };
                if (deliveryRoot !== item.postId) {
                  const root = await readDevMmPollVerifiedSource({ postId: deliveryRoot, authorId: item.authorId, fetchPage });
                  if (root) await appendTurn(root);
                  const history = await readDevMmPollThreadHistory({ postId: item.postId, rootId: deliveryRoot, authorId: item.authorId, fetchPage, allowUnmentioned: true });
                  for (const entry of history) await appendTurn(entry);
                }
                const expected = await store.listCreateThreadTurns(lease!, deliveryRoot, item.authorId, principalId);
                if (JSON.stringify(observed.sort()) !== JSON.stringify(expected.sort())) throw new Error("DEV_MM_CREATE_THREAD_CONTEXT_CHANGED");
                messages.push({ role: "user", content: message });
                while (messages.length > 1 && (messages.length > 30 || Buffer.byteLength(JSON.stringify(messages), "utf8") > 12000)) {
                  messages.shift();
                  if (messages[0]?.role === "assistant") messages.shift();
                }
                return messages;
              };
              let createMessages: Awaited<ReturnType<typeof readCreateMessages>>;
              try { createMessages = await readCreateMessages(); }
              catch {
                await store.finish(lease, item.postId, "INPUT_UNAVAILABLE");
                logDevMmPoll("SKIPPED", "INPUT_UNAVAILABLE", 0);
                return;
              }
              let creationSelected = false;
              try { creationSelected = await isDevMmCreateThreadTurn({ messages: createMessages, model: input.agentModel }); }
              catch (error) { console.log(`DEV_MM_AGENT stage=CREATE_ROUTE code=${devMmAgentFailure(error)}`); }
              if (creationSelected) {
                let text = "Не удалось подготовить задачу. Попробуйте позже.";
                let beforeSend: (() => Promise<boolean>) | undefined;
                let onDeliveredThreadPost: ((post: { channelId: string; postId: string; text: string }) => Promise<void>) | undefined;
                try {
                  const prepared = await runDevMmCreateThreadAgent({ messages: createMessages, model: input.agentModel,
                    runtime: creation.runtime, authorize: authorizeCreate });
                  text = prepared.answer;
                  beforeSend = prepared.revalidate;
                  if (prepared.proposal) {
                    const presentation = await prepareDevMmCreatePresentation({ draft: prepared.proposal, channelId: devMattermostChannelId,
                      sourcePostId: item.postId, expiresAt: new Date(clock() + 600_000),
                      revalidate: creation.runtime.revalidate, store: creation.store });
                    text = presentation.text;
                    beforeSend = async () => await prepared.revalidate() && await presentation.beforeSend();
                    onDeliveredThreadPost = presentation.onDeliveredPost;
                  }
                } catch (error) { console.log(`DEV_MM_AGENT stage=CREATE_THREAD code=${devMmAgentFailure(error)}`); }
                const recordPresentation = onDeliveredThreadPost;
                onDeliveredThreadPost = async (post) => {
                  if (recordPresentation) await recordPresentation(post);
                  if (!(await store.createThreadSession(lease!, { rootId: deliveryRoot, authorId: item.authorId,
                    principalId, sourcePostId: item.postId, sourceText: message, botPostId: post.postId, botText: post.text })))
                    throw new Error("DEV_MM_CREATE_THREAD_SESSION_INVALID");
                };
                await deliverDevMmPublic({ store, lease, authorization: input.authorization, postId: item.postId,
                  threadRootId: deliveryRoot, text, onDeliveredThreadPost,
                  beforeThreadSend: async () => await authorizeCreate() && await readDeliveryRoot() === deliveryRoot &&
                    (!unmentioned || JSON.stringify(await readSession(deliveryRoot, item.authorId)) === JSON.stringify(activeSession)) &&
                    JSON.stringify(await readCreateMessages()) === JSON.stringify(createMessages) && (!beforeSend || await beforeSend()),
                  post: input.post, clock });
                return;
              }
            }
          }
          if (unmentioned) {
            await store.finish(lease, item.postId, "INPUT_UNAVAILABLE");
            return;
          }
          const readContext = async () => {
            if (await readDeliveryRoot() !== deliveryRoot) throw new Error("DEV_MM_AGENT_CONTEXT_CHANGED");
            if (deliveryRoot === item.postId) return [];
            const root = await readDevMmPollThreadRoot({ postId: item.postId, authorId: item.authorId, message, fetchPage });
            if (root ? root.postId !== deliveryRoot || !(await store.hasDeliveredThreadRoot(lease!, root.postId, item.authorId, true))
              : !(await isDevMmPollThreadRootAvailable({ rootId: deliveryRoot, fetchPage })))
              throw new Error("DEV_MM_AGENT_CONTEXT_UNAVAILABLE");
            const candidates = await readDevMmPollThreadHistory({ postId: item.postId, rootId: deliveryRoot, authorId: item.authorId, fetchPage });
            const history = [];
            for (const entry of candidates) {
              if (await store.hasDeliveredThreadRoot(lease!, entry.postId, item.authorId, true)) history.push(entry);
            }
            return root ? [root, ...history] : history;
          };
          let text = "Не удалось обработать запрос через Hermes. Попробуйте позже.";
          let revalidate: (() => Promise<void>) | undefined;
          let evidence: DevMmAgentEvidence | undefined;
          let context: Awaited<ReturnType<typeof readContext>> | undefined;
          let priorReplies: Awaited<ReturnType<typeof readDevMmThreadPrivateReplies>> = [];
          const readReplies = async () => input.openDirect && context?.length
            ? await readDevMmThreadPrivateReplies({ store, lease: lease!, authorId: item.authorId, principalId,
              sourcePostIds: context.map((entry) => entry.postId), open: input.openDirect }) : [];
          try {
            if (!input.agentModel || !input.agentSearch) throw new Error("DEV_MM_AGENT_UNAVAILABLE");
            context = await readContext();
            if (!(await authorize()) || JSON.stringify(await readContext()) !== JSON.stringify(context))
              throw new Error("DEV_MM_AGENT_CONTEXT_CHANGED");
            priorReplies = await readReplies();
            const channel = priorReplies.length ? await store.directChannelForAuthor(lease!, item.authorId, principalId) : null;
            const inherited: DevMmAgentReadEvidence[] = [];
            const messages: { role: "user" | "assistant"; content: string }[] = [];
            for (const entry of context) {
              messages.push({ role: "user", content: entry.message });
              for (const reply of priorReplies.filter((candidate) => candidate.sourcePostId === entry.postId)) {
                const reads = channel ? await store.readAgentEvidence(lease!, channel, reply.postId, reply.message) : null;
                if (!reads) continue;
                messages.push({ role: "assistant", content: reply.message });
                for (const read of reads) if (!inherited.some((candidate) => JSON.stringify(candidate) === JSON.stringify(read))) inherited.push(read);
              }
            }
            messages.push({ role: "user", content: message });
            console.log(`DEV_MM_AGENT_CONTEXT scope=THREAD users=${messages.filter((entry) => entry.role === "user").length} bots=${messages.filter((entry) => entry.role === "assistant").length} reads=${inherited.length}`);
            const prepared = await createDevMmPreparedAgentBridge({ model: input.agentModel, search: input.agentSearch, authorize,
              renew: async () => { await store.renew(lease!); } })(messages, inherited);
            text = prepared.answer;
            revalidate = prepared.revalidate;
            evidence = { answer: text, reads: prepared.evidence };
            console.log("DEV_MM_AGENT stage=ANSWER code=OK");
          } catch (error) {
            console.log(`DEV_MM_AGENT stage=ANSWER code=${devMmAgentFailure(error)}`);
          }
          if (input.env.AWP_DEV_HERMES_MM_CHAT_ENABLED === "true" && evidence && evidence.reads.length === 0 &&
            priorReplies.length === 0 && !privateQuestion.test(message.replace(/@awp-bot/giu, "")) && context && revalidate) {
            await deliverDevMmPublic({ store, lease, authorization: input.authorization, postId: item.postId,
              threadRootId: deliveryRoot, text, post: input.post, clock,
              beforeThreadSend: async () => {
                try {
                  if (!(await authorize()) || await readDeliveryRoot() !== deliveryRoot ||
                    JSON.stringify(await readContext()) !== JSON.stringify(context) || (await readReplies()).length !== 0) return false;
                  await revalidate();
                  return await authorize();
                } catch { return false; }
              } });
            return;
          }
          const delivered = await deliverDevMmPoll({
            store, lease, authorization: input.authorization, postId: item.postId, threadRootId: deliveryRoot,
            authorId: item.authorId, text, bound: true, post: input.post, clock,
            ...(input.openDirect && input.planDirect && input.readAssigneeIdentity && input.toolPlan
              ? { directContextPrincipalId: principalId } : {}),
            ...(evidence && input.openDirect && input.planDirect && input.readAssigneeIdentity && input.toolPlan
              ? { agentEvidence: evidence } : {}),
            beforeThreadSend: async () => await readDeliveryRoot() === deliveryRoot,
            beforePrivateSend: async () => {
              try {
                if (!(await authorize()) || await readDeliveryRoot() !== deliveryRoot) return false;
                if (context && JSON.stringify(await readContext()) !== JSON.stringify(context)) return false;
                if (context && JSON.stringify(await readReplies()) !== JSON.stringify(priorReplies)) return false;
                if (revalidate) await revalidate();
                return await authorize();
              } catch { return false; }
            },
          });
          if (delivered.retryAfterMs) {
            nextAt = clock() + delivered.retryAfterMs;
            if (delivered.httpStatus === 429) pauseMs = delivered.retryAfterMs;
          }
          logDevMmPoll(delivered.code === "DELIVERED" ? "DELIVERED" : "FAILED",
            delivered.code === "DELIVERED" ? "OK" : delivered.code === "AMBIGUOUS" ? "OTHER" : delivered.code,
            delivered.httpStatus);
          return;
        }
        const hermesOnly = input.env.AWP_ENVIRONMENT === "NON_PROD" && input.env.AWP_SUPERADMIN_ENVIRONMENT === "dev";
        const fallbackIntent = hermesOnly ? { kind: "UNKNOWN" as const } : parseDevMmPollRequest(message);
        let intent = fallbackIntent;
        let expectedPrincipalId: string | undefined;
        let chatAnswer: string | undefined;
        let clarification: { id: string; principalId: string; live?: true } | undefined;
        let beforePrivateSend: (() => Promise<boolean>) | undefined;
        let beforePublicSend: (() => Promise<boolean>) | undefined;
        let namedClassification: unknown;
        let planUnavailable = hermesOnly;
        let preparedThread: { plan: DevMmThreadPlan; root: { postId: string; message: string };
          history: { postId: string; message: string }[]; privateReplies: { postId: string; sourcePostId: string; message: string }[];
          publicDialogue: { postId: string; role: "USER" | "BOT"; message: string }[];
          choice: Awaited<ReturnType<typeof store.threadChoice>> } | undefined;
        if (message.length <= 2000 && message.trim() && input.toolPlan && input.planThread && input.readAssigneeIdentity &&
          input.env.AWP_ENVIRONMENT === "NON_PROD" && input.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
          input.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED === "true") {
          const authority = await input.source.transaction((manager) => currentDevMmPollReadAuthority(manager, input.env, item.authorId));
          if (authority.state === "ALLOWED") {
            expectedPrincipalId = authority.principalId;
            const readRoot = async () => await readDevMmPollThreadRoot({ postId: item.postId, authorId: item.authorId, message, fetchPage });
            const root = await readRoot();
            const rootDelivered = root ? await store.hasDeliveredThreadRoot(lease, root.postId, item.authorId, true) : false;
            console.log(`DEV_MM_CONTEXT stage=PUBLIC_ROOT code=${!root ? (deliveryRoot === item.postId ? "NO_THREAD" : "ROOT_UNAVAILABLE") : rootDelivered ? "READY" : "NOT_DELIVERED"}`);
            if (root && rootDelivered) {
              const choice = await store.threadChoice(lease, root.postId, item.authorId, expectedPrincipalId);
              const history: { postId: string; message: string }[] = [];
              const candidates = await readDevMmPollThreadHistory({ postId: item.postId, rootId: root.postId, authorId: item.authorId, fetchPage });
              for (const candidate of candidates) {
                if (await store.hasDeliveredThreadRoot(lease, candidate.postId, item.authorId, true)) history.push(candidate);
              }
              while (history.length && (history.reduce((total, entry) => total + entry.message.length, 0) > 6000 ||
                Buffer.byteLength(JSON.stringify({ mode: "THREAD", rootMessage: root.message, message, history: history.map((entry) => entry.message) }), "utf8") > 16000)) history.shift();
              const readReplies = async () => {
                if (!input.openDirect || choice.state === "UNAVAILABLE") return [];
                const replies = await readDevMmThreadPrivateReplies({ store, lease: lease!, authorId: item.authorId,
                  principalId: expectedPrincipalId!, sourcePostIds: [root, ...history].map((entry) => entry.postId), open: input.openDirect });
                return await verifyDevMmThreadReplies({ source: input.source, env: input.env, authorId: item.authorId,
                  principalId: expectedPrincipalId!, replies: replies.slice(-10), readIdentity: input.readAssigneeIdentity!,
                  renew: async () => { await store.renew(lease!); } });
              };
              const privateReplies = await readReplies();
              console.log(`DEV_MM_THREAD_CONTEXT stage=PREPARE candidates=${Math.min(candidates.length, 50)} accepted=${Math.min(history.length, 50)} private=${Math.min(privateReplies.length, 50)} choice=${choice.state}`);
              const publicDialogue = await readDevMmPollThreadPublicDialogue({ postId: item.postId, rootId: root.postId, authorId: item.authorId, fetchPage });
              const acceptedHistory = new Set(history.map((entry) => entry.postId));
              const entries = [{ ...root, role: "USER" as const }, ...(publicDialogue.length
                ? publicDialogue.filter((entry) => entry.role === "BOT" ? entry.message !== devMmPollThreadMessage : acceptedHistory.has(entry.postId))
                : history.map((entry) => ({ ...entry, role: "USER" as const })))];
              const dialogue: DevMmDirectMessage[] = entries.flatMap((entry): DevMmDirectMessage[] => [
                { role: entry.role, message: entry.message },
                ...(entry.role === "USER" ? privateReplies.filter((reply) => reply.sourcePostId === entry.postId).map((reply) => ({ role: "BOT" as const, message: reply.message })) : []),
              ]);
              while (dialogue.length && (dialogue.length > 49 ||
                dialogue.reduce((total, entry) => total + entry.message.length, message.length) > 6000 ||
                Buffer.byteLength(JSON.stringify({ mode: "THREAD", rootMessage: root.message, message, history: history.map((entry) => entry.message), dialogue }), "utf8") > 16000)) dialogue.shift();
              console.log(`DEV_MM_THREAD_CONTEXT stage=MODEL users=${Math.min(dialogue.filter((entry) => entry.role === "USER").length, 50)} bots=${Math.min(dialogue.filter((entry) => entry.role === "BOT").length, 50)}`);
              const currentAuthority = await input.source.transaction((manager) => currentDevMmPollReadAuthority(manager, input.env, item.authorId));
              const currentRoot = await readRoot();
              const currentHistory = await readDevMmPollThreadHistory({ postId: item.postId, rootId: root.postId, authorId: item.authorId, fetchPage });
              if (currentAuthority.state !== "ALLOWED" || currentAuthority.principalId !== expectedPrincipalId ||
                currentRoot?.postId !== root.postId || currentRoot.message !== root.message ||
                !(await store.hasDeliveredThreadRoot(lease, root.postId, item.authorId, true)) ||
                JSON.stringify(await store.threadChoice(lease, root.postId, item.authorId, expectedPrincipalId)) !== JSON.stringify(choice) ||
                JSON.stringify(await readReplies()) !== JSON.stringify(privateReplies) ||
                JSON.stringify(await readDevMmPollThreadPublicDialogue({ postId: item.postId, rootId: root.postId, authorId: item.authorId, fetchPage })) !== JSON.stringify(publicDialogue)) throw new Error("DEV_MM_THREAD_CONTEXT_CHANGED");
              for (const entry of history) {
                if (!currentHistory.some((current) => current.postId === entry.postId && current.message === entry.message) ||
                  !(await store.hasDeliveredThreadRoot(lease, entry.postId, item.authorId, true))) throw new Error("DEV_MM_THREAD_CONTEXT_CHANGED");
              }
              const beforePlan = await input.source.transaction((manager) => currentDevMmPollReadAuthority(manager, input.env, item.authorId));
              if (beforePlan.state !== "ALLOWED" || beforePlan.principalId !== expectedPrincipalId) throw new Error("DEV_MM_POLL_AUTH_DENIED");
              let plan: DevMmThreadPlan = { action: "UNAVAILABLE" };
              if (choice.state !== "UNAVAILABLE") {
                try {
                  const proposed = await input.planThread(root.message, message, history.map((entry) => entry.message), dialogue);
                  plan = parseDevMmThreadPlan(typeof proposed === "string" ? { action: proposed } : proposed,
                    [message, ...history.map((entry) => entry.message), ...dialogue.map((entry) => entry.message)]);
                } catch (error) { logDevMmHermes("THREAD_PLAN", devMmHermesFailure(error)); }
              }
              preparedThread = { plan, root, history, privateReplies, publicDialogue, choice };
            }
          }
        }
        if (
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
              let classified: unknown;
              if (preparedThread) {
                if (preparedThread.plan.action === "INDEPENDENT") {
                  try { classified = parseDevMmContextClassification(preparedThread.plan.classification, message); }
                  catch { classified = "UNKNOWN"; }
                  if (classified && typeof classified === "object" && "intent" in classified &&
                    !["ASSIGNED_PERSON", "ASSIGNED_LOGIN", "ASSIGNED_SELF", "LIST_TASKS", "SEARCH_TASKS"].includes(String(classified.intent)))
                    classified = classified.intent;
                } else classified = "UNKNOWN";
              } else classified = await input.classify(message);
              const classification = classified;
              namedClassification = classification;
              planUnavailable = classification === "UNKNOWN";
              logDevMmHermes(
                "CLASSIFIER",
                classification === "GENERAL"
                  ? "GENERAL"
                  : classification === "UNKNOWN"
                    ? "UNKNOWN"
                    : "OTHER_INTENT",
              );
              const classifiedIntent = devMmClassifiedIntent(
                message,
                classification,
                !hermesOnly && !input.toolPlan,
              );
              if (hermesOnly && (classifiedIntent.kind === "UNKNOWN" || classifiedIntent.kind === "MINE") && classification !== "GENERAL") planUnavailable = true;
              intent = hermesOnly || input.toolPlan
                ? hermesOnly && classifiedIntent.kind === "MINE" ? { kind: "UNKNOWN" } : classifiedIntent
                : classifiedIntent.kind === "UNKNOWN" ||
                    fallbackIntent.kind === "ASSIGNED_TASKS" ||
                    (fallbackIntent.kind !== "UNKNOWN" &&
                      fallbackIntent.kind !== classifiedIntent.kind)
                  ? fallbackIntent
                  : classifiedIntent;
              if (
                classification === "GENERAL" &&
                intent.kind === "UNKNOWN" &&
                input.env.AWP_DEV_HERMES_MM_CHAT_ENABLED === "true" &&
                input.chat && !preparedThread
              ) {
                try {
                  chatAnswer = parseDevMmChatResponse(await input.chat(message)).answer;
                  logDevMmHermes("CHAT", "OK");
                } catch (error) {
                  logDevMmHermes("CHAT", devMmHermesFailure(error));
                  chatAnswer = undefined;
                }
              } else if (classification === "GENERAL" && intent.kind === "UNKNOWN") {
                logDevMmHermes("CHAT", "DISABLED");
              }
            } catch (error) {
              logDevMmHermes("CLASSIFIER", devMmHermesFailure(error));
              if (hermesOnly || input.toolPlan) planUnavailable = true;
              const fallback = devMmClassifiedIntent(message, "UNKNOWN", !hermesOnly);
              intent = hermesOnly || input.toolPlan
                ? { kind: "UNKNOWN" }
                : fallback.kind === "UNKNOWN"
                  ? fallbackIntent
                  : fallback;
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
            true,
          ),
        );
        if (
          (hermesOnly || input.toolPlan) &&
          planUnavailable &&
          intent.kind === "UNKNOWN" &&
          answer.state === "ANSWER"
        ) {
          answer = {
            state: "ANSWER",
            text: "Не удалось понять запрос или связаться с Hermes. Попробуйте переформулировать вопрос или повторить позже.",
          };
        }
        if (
          (hermesOnly || input.toolPlan) &&
          namedClassification === "GENERAL" &&
          !chatAnswer &&
          answer.state === "ANSWER"
        ) {
          answer = { state: "ANSWER", text: "Не удалось получить ответ Hermes. Попробуйте позже." };
        }
        if (
          expectedPrincipalId &&
          input.readAssigneeIdentity &&
          (input.toolPlan || fallbackIntent.kind === "ASSIGNEE" || fallbackIntent.kind === "UNKNOWN") &&
          intent.kind === "ASSIGNEE"
        ) {
          const namedInput = {
            source: input.source,
            env: input.env,
            authorId: item.authorId,
            principalId: expectedPrincipalId,
            message,
            classification: namedClassification,
            readIdentity: input.readAssigneeIdentity,
          };
          const namedAnswer = input.toolPlan
            ? await answerDevMmLiveNamedAssignee({ ...namedInput, ...(input.openClarification ? { postId: item.postId } : {}), renew: async () => { await store.renew(lease!); } })
            : await answerDevMmNamedAssignee({ ...namedInput, ...(input.openClarification ? { postId: item.postId } : {}) });
          if (namedAnswer) {
            answer = namedAnswer;
            if (namedAnswer.state === "ANSWER") clarification = namedAnswer.clarification;
            if (input.toolPlan && namedAnswer.state === "ANSWER" && !namedAnswer.clarification) {
              beforePrivateSend = async () => {
                const current = await answerDevMmLiveNamedAssignee({ ...namedInput, renew: async () => { await store.renew(lease!); } });
                return current?.state === "ANSWER" && current.text === namedAnswer.text;
              };
            }
          }
        }
        if (
          input.toolPlan && expectedPrincipalId && input.readAssigneeIdentity &&
          intent.kind === "ASSIGNED_TASKS" && intent.target === "JIRA_LOGIN"
        ) {
          const liveInput = {
            source: input.source, env: input.env, authorId: item.authorId,
            principalId: expectedPrincipalId, message, classification: namedClassification,
            readIdentity: input.readAssigneeIdentity,
            renew: async () => { await store.renew(lease!); },
          };
          const liveAnswer = await answerDevMmLiveNamedAssignee({
            ...liveInput, ...(input.openClarification ? { postId: item.postId } : {}),
          });
          if (liveAnswer) {
            answer = liveAnswer;
            if (liveAnswer.state === "ANSWER") {
              clarification = liveAnswer.clarification;
              if (!clarification) beforePrivateSend = async () => {
                const current = await answerDevMmLiveNamedAssignee(liveInput);
                return current?.state === "ANSWER" && current.text === liveAnswer.text;
              };
            }
          }
        }
        if (
          answer.state === "ANSWER" &&
          answer.listFacts &&
          answer.listSnapshot &&
          message.length <= 2000 &&
          input.env.AWP_ENVIRONMENT === "NON_PROD" &&
          input.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
          input.env.AWP_DEV_HERMES_MM_CHAT_ENABLED === "true" &&
          input.chat && !preparedThread
        ) {
          const initial = answer;
          const facts = answer.listFacts;
          let modelText: string | undefined;
          try {
            await store.renew(lease);
            modelText = parseDevMmListChatResponse(
              await input.chat(message, undefined, facts),
              facts,
            ).answer;
            logDevMmHermes("CHAT", "OK");
          } catch (error) {
            logDevMmHermes("CHAT", devMmHermesFailure(error));
          }
          const current = await input.source.transaction((manager) =>
            answerDevMmPollRequest(
              manager,
              input.env,
              item.authorId,
              message,
              intent,
              expectedPrincipalId,
              true,
            ),
          );
          if (current.state !== "ANSWER" || current.listSnapshot !== initial.listSnapshot) {
            answer = { state: "DENIED" };
          } else if (modelText) {
            answer = {
              state: "ANSWER",
              text: `${facts.scope === "PROJECT" ? "Последние задачи проекта в AWP:\n" : ""}${modelText}${facts.hasMore ? "\nПоказаны первые 10 запросов." : ""}`,
            };
          } else {
            answer = current;
          }
        }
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
                  input.chat && !preparedThread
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
        if (
          preparedThread && input.toolPlan && input.planThread && expectedPrincipalId && input.readAssigneeIdentity &&
          answer.state === "ANSWER"
        ) {
          const readRoot = async () => await readDevMmPollThreadRoot({
            postId: item.postId, authorId: item.authorId, message, fetchPage,
          });
          const root = await readRoot();
          if (root && root.postId === preparedThread.root.postId && root.message === preparedThread.root.message &&
            await store.hasDeliveredThreadRoot(lease, root.postId, item.authorId, true)) {
            let plan: DevMmThreadPlan = { action: "CLARIFY" };
            let assigneeContext: { message: string; classification: unknown } | undefined;
            const history: { postId: string; message: string }[] = [];
            let privateReplies: { postId: string; sourcePostId: string; message: string }[] = [];
            const choice = await store.threadChoice(lease, root.postId, item.authorId, expectedPrincipalId);
            const readVerifiedReplies = async () => {
              if (!input.openDirect || choice.state === "UNAVAILABLE") return [];
              const sources = [root, ...history];
              const replies = await readDevMmThreadPrivateReplies({ store, lease: lease!, authorId: item.authorId,
                principalId: expectedPrincipalId, sourcePostIds: sources.map((entry) => entry.postId), open: input.openDirect });
              return await verifyDevMmThreadReplies({ source: input.source, env: input.env, authorId: item.authorId,
                principalId: expectedPrincipalId, replies: replies.slice(-10), readIdentity: input.readAssigneeIdentity!,
                renew: async () => { await store.renew(lease!); } });
            };
            try {
              await store.renew(lease);
              const candidates = await readDevMmPollThreadHistory({ postId: item.postId, rootId: root.postId, authorId: item.authorId, fetchPage });
              for (const candidate of candidates) {
                if (await store.hasDeliveredThreadRoot(lease, candidate.postId, item.authorId, true)) history.push(candidate);
              }
              while (history.length && (history.reduce((total, entry) => total + entry.message.length, 0) > 6000 ||
                Buffer.byteLength(JSON.stringify({ mode: "THREAD", rootMessage: root.message, message, history: history.map((entry) => entry.message) }), "utf8") > 16000)) history.shift();
              const authority = await input.source.transaction((manager) => currentDevMmPollReadAuthority(manager, input.env, item.authorId));
              if (authority.state !== "ALLOWED" || authority.principalId !== expectedPrincipalId)
                throw new Error("DEV_MM_POLL_AUTH_DENIED");
              const sources = choice.state === "SELECTED" ? [root] : [...history].reverse().concat(root);
              for (const entry of sources) {
                try {
                  const classification = parseDevMmContextClassification(preparedThread.plan.classification, entry.message);
                  if (classification.intent !== "ASSIGNED_PERSON" && classification.intent !== "ASSIGNED_LOGIN") break;
                  assigneeContext = { message: entry.message, classification };
                  break;
                } catch { continue; }
              }
              logDevMmHermes("THREAD_ROOT", assigneeContext ? "OK" : "UNKNOWN");
              privateReplies = await readVerifiedReplies();
              if (JSON.stringify(history) !== JSON.stringify(preparedThread.history) ||
                JSON.stringify(privateReplies) !== JSON.stringify(preparedThread.privateReplies) ||
                JSON.stringify(choice) !== JSON.stringify(preparedThread.choice)) throw new Error("DEV_MM_THREAD_CONTEXT_CHANGED");
              const currentAuthority = await input.source.transaction((manager) => currentDevMmPollReadAuthority(manager, input.env, item.authorId));
              if (currentAuthority.state !== "ALLOWED" || currentAuthority.principalId !== expectedPrincipalId)
                throw new Error("DEV_MM_POLL_AUTH_DENIED");
              const currentRoot = await readRoot();
              if (currentRoot?.postId !== root.postId || currentRoot.message !== root.message ||
                !(await store.hasDeliveredThreadRoot(lease, root.postId, item.authorId, true)) ||
                JSON.stringify(await store.threadChoice(lease, root.postId, item.authorId, expectedPrincipalId)) !== JSON.stringify(choice))
                throw new Error("DEV_MM_THREAD_CONTEXT_CHANGED");
              const currentHistory = await readDevMmPollThreadHistory({ postId: item.postId, rootId: root.postId, authorId: item.authorId, fetchPage });
              for (const entry of history) {
                if (!currentHistory.some((current) => current.postId === entry.postId && current.message === entry.message) ||
                  !(await store.hasDeliveredThreadRoot(lease, entry.postId, item.authorId, true)))
                  throw new Error("DEV_MM_THREAD_CONTEXT_CHANGED");
              }
              if (input.openDirect && JSON.stringify(await readVerifiedReplies()) !== JSON.stringify(privateReplies))
                throw new Error("DEV_MM_THREAD_CONTEXT_CHANGED");
              const beforePlan = await input.source.transaction((manager) => currentDevMmPollReadAuthority(manager, input.env, item.authorId));
              if (beforePlan.state !== "ALLOWED" || beforePlan.principalId !== expectedPrincipalId)
                throw new Error("DEV_MM_POLL_AUTH_DENIED");
              plan = preparedThread.plan;
              logDevMmHermes("THREAD_PLAN", plan.action === "CLARIFY" ? "CLARIFY" : plan.action === "UNAVAILABLE" ? "UNAVAILABLE" : "OK");
              console.log(`DEV_MM_THREAD_ACTION action=${plan.action}`);
            } catch (error) {
              logDevMmHermes("THREAD_PLAN", devMmHermesFailure(error));
              throw error;
            }
            if (plan.action === "UNAVAILABLE") {
              chatAnswer = undefined;
              clarification = undefined;
              beforePrivateSend = undefined;
              answer = { state: "ANSWER", text: "Не удалось обработать продолжение диалога. Попробуйте ещё раз позже." };
            } else if (plan.action === "CHAT" && plan.answer && input.env.AWP_DEV_HERMES_MM_CHAT_ENABLED === "true") {
              const stillAllowed = async () => {
                const authority = await input.source.transaction((manager) => currentDevMmPollReadAuthority(manager, input.env, item.authorId));
                const currentRoot = await readRoot();
                if (!(authority.state === "ALLOWED" && authority.principalId === expectedPrincipalId &&
                  currentRoot?.postId === root.postId && currentRoot.message === root.message &&
                  await store.hasDeliveredThreadRoot(lease!, root.postId, item.authorId, true) &&
                  JSON.stringify(await store.threadChoice(lease!, root.postId, item.authorId, expectedPrincipalId)) === JSON.stringify(choice) &&
                  JSON.stringify(await readDevMmPollThreadPublicDialogue({ postId: item.postId, rootId: root.postId, authorId: item.authorId, fetchPage })) === JSON.stringify(preparedThread!.publicDialogue) &&
                  JSON.stringify(await readVerifiedReplies()) === JSON.stringify(preparedThread!.privateReplies))) return false;
                for (const entry of history) {
                  if (!(await store.hasDeliveredThreadRoot(lease!, entry.postId, item.authorId, true))) return false;
                }
                return true;
              };
              chatAnswer = plan.answer;
              answer = { state: "ANSWER", text: plan.answer };
              if (privateReplies.length || [root.message, message, ...history.map((entry) => entry.message)].some((text) => privateQuestion.test(text.replace(/@awp-bot\b/giu, "")))) {
                chatAnswer = undefined;
                beforePrivateSend = stillAllowed;
              } else beforePublicSend = stillAllowed;
            } else if (plan.action !== "INDEPENDENT") {
              chatAnswer = undefined;
              clarification = undefined;
              beforePrivateSend = undefined;
              const threadInput = {
                source: input.source, env: input.env, authorId: item.authorId,
                principalId: expectedPrincipalId, rootMessage: assigneeContext?.message ?? root.message, message,
                classification: assigneeContext?.classification, action: plan.action,
                ...(plan.taskKey ? { contextTaskKey: plan.taskKey } : {}),
                ...(choice.state === "SELECTED" ? { selectedChoice: choice.choice } : {}),
                readIdentity: input.readAssigneeIdentity,
                ...(input.readTask ? { readTask: input.readTask } : {}),
                renew: async () => { await store.renew(lease!); },
              };
              const threadAnswer = await answerDevMmThread(threadInput);
              console.log(`DEV_MM_THREAD_RESULT state=${threadAnswer.state} source=${assigneeContext ? "MATCH" : choice.state === "SELECTED" ? "CHOICE" : "MISSING"}`);
              answer = threadAnswer;
              if (threadAnswer.state === "ANSWER") {
                const sameRoot = async () => {
                  const current = await readRoot();
                  if (current?.postId !== root.postId || current.message !== root.message ||
                    !(await store.hasDeliveredThreadRoot(lease!, root.postId, item.authorId, true))) return false;
                  if (JSON.stringify(await store.threadChoice(lease!, root.postId, item.authorId, expectedPrincipalId)) !== JSON.stringify(choice)) return false;
                  const currentHistory = await readDevMmPollThreadHistory({ postId: item.postId, rootId: root.postId, authorId: item.authorId, fetchPage });
                  for (const entry of history) {
                    if (!currentHistory.some((item) => item.postId === entry.postId && item.message === entry.message) ||
                      !(await store.hasDeliveredThreadRoot(lease!, entry.postId, item.authorId, true))) return false;
                  }
                  if (input.openDirect) {
                    const currentReplies = await readVerifiedReplies();
                    if (JSON.stringify(currentReplies) !== JSON.stringify(privateReplies)) return false;
                  }
                  if (JSON.stringify(await readDevMmPollThreadPublicDialogue({ postId: item.postId, rootId: root.postId, authorId: item.authorId, fetchPage })) !== JSON.stringify(preparedThread!.publicDialogue)) return false;
                  return true;
                };
                beforePrivateSend = async () => {
                  if (!(await sameRoot())) return false;
                  const current = await answerDevMmThread(threadInput);
                  return current.state === "ANSWER" && current.text === threadAnswer.text && await sameRoot();
                };
              }
            }
          } else answer = { state: "DENIED" };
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
                threadRootId: deliveryRoot,
                beforeThreadSend: async () => await readDeliveryRoot() === deliveryRoot && (!beforePublicSend || await beforePublicSend()),
                text: chatAnswer,
                post: input.post,
                clock,
              })
            : await deliverDevMmPoll({
                store,
                lease,
                authorization: input.authorization,
                postId: item.postId,
                threadRootId: deliveryRoot,
                beforeThreadSend: async () => await readDeliveryRoot() === deliveryRoot,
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
                ...(answer.state === "ANSWER" && expectedPrincipalId && input.openDirect && input.planDirect &&
                  input.readAssigneeIdentity && input.toolPlan && input.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED === "true"
                  ? { directContextPrincipalId: expectedPrincipalId } : {}),
                beforePrivateSend: async () => await readDeliveryRoot() === deliveryRoot &&
                  (!beforePrivateSend || await beforePrivateSend()),
                ...(clarification
                  ? {
                      clarification,
                      beforeClarificationSend: async () => clarification!.live && input.readAssigneeIdentity
                        ? await isDevMmLiveClarificationPromptAllowed({
                            source: input.source, env: input.env, authorId: item.authorId,
                            principalId: clarification!.principalId, clarificationId: clarification!.id,
                            postId: item.postId, readIdentity: input.readAssigneeIdentity,
                            renew: async () => { await store.renew(lease!); },
                          })
                        : await input.source.transaction((manager) =>
                          isDevMmClarificationPromptAllowed(manager, input.env, {
                            authorId: item.authorId,
                            principalId: clarification!.principalId,
                            clarificationId: clarification!.id,
                            postId: item.postId,
                          }),
                        ),
                    }
                  : {}),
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
