import type { DataSource } from "typeorm";

import type { DevMmAgentModel } from "../hermes/dev-mm-agent.ts";
import type { DevMmTaskFacts } from "../hermes/dev-mm-chat.ts";
import { type DevMmDirectMessage, type DevMmDirectPlan, parseDevMmDirectMessages } from "../hermes/dev-mm-tool-plan.ts";
import type { createDevMmLabelledSearch } from "../jira/dev-mm-labelled-search.ts";
import { createDevMmPreparedAgentBridge, type DevMmAgentReadEvidence } from "./dev-mm-agent-bridge.ts";
import { processDevMmCreateConfirmation } from "./dev-mm-create-confirmation-flow.ts";
import type { createDevMmCreateDirectContext } from "./dev-mm-create-direct-context.ts";
import { prepareDevMmCreatePresentation } from "./dev-mm-create-presentation.ts";
import { answerDevMmDirect } from "./dev-mm-direct-answer.ts";
import { readDevMmDirectContext } from "./dev-mm-direct-context.ts";
import { deliverDevMmDirect } from "./dev-mm-direct-delivery.ts";
import type { DevMmPollAuthorization } from "./dev-mm-poll-authorization.ts";
import { devMmAgentFailure } from "./dev-mm-poll-diagnostics.ts";
import { readDevMmPollThreadRoot, readDevMmPollVerifiedSource } from "./dev-mm-poll-page.ts";
import { currentDevMmPollCreateAuthority, currentDevMmPollReadAuthority } from "./dev-mm-poll-read-authority.ts";
import type { DevMmAgentEvidence, DevMmDirectChannel, DevMmPollLease, DevMmPollStore } from "./dev-mm-poll-store.ts";
import { verifyDevMmThreadReplies } from "./dev-mm-thread-verified-replies.ts";

export async function processDevMmDirect(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  store: DevMmPollStore;
  lease: DevMmPollLease;
  item: DevMmDirectChannel & { postId: string };
  authorization: DevMmPollAuthorization;
  open: (target: DevMmDirectChannel) => Promise<{ page: (page: number, perPage: number) => Promise<unknown>; close: () => void }>;
  fetchPublicPage: (page: number, perPage: number) => Promise<unknown>;
  classify: (message: string) => Promise<unknown>;
  planDirect: (history: DevMmDirectMessage[]) => Promise<DevMmDirectPlan>;
  readIdentity: (target: { connectionId: string; externalEntityId: string }) => Promise<{ login: string; displayName: string | null } | null>;
  readTask?: (target: { connectionId: string; externalEntityId: string }) => Promise<DevMmTaskFacts>;
  post: (path: string, body: unknown) => Promise<Response>;
  clock?: () => number;
  agentModel?: DevMmAgentModel;
  agentSearch?: Parameters<typeof createDevMmLabelledSearch>[0]["search"];
  createContext?: (input: { authorId: string; principalId: string; channelId: string;
    threadRootId?: string;
    fetchPage: (page: number, perPage: number) => Promise<unknown>; renew: () => Promise<void> }) =>
      ReturnType<typeof createDevMmCreateDirectContext>;
}): Promise<number> {
  console.log("DEV_MM_CONTEXT stage=DIRECT code=PICKED");
  const agentEnabled = input.env.AWP_ENVIRONMENT === "NON_PROD" && input.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
    input.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED === "true" && input.env.AWP_DEV_HERMES_MM_AGENT_ENABLED === "true";
  const reader = await input.open(input.item);
  try {
    const readContext = async () => {
      const context = await readDevMmDirectContext({ ...input, fetchPage: reader.page });
      if (!context) return null;
      const replies = context.filter((entry) => entry.role === "BOT").map((entry) => ({
        postId: entry.postId, sourcePostId: entry.origin?.sourcePostId ?? "", message: entry.message,
      }));
      const ids = new Set<string>();
      if (agentEnabled) {
        for (const reply of replies) {
          if (await input.store.readAgentEvidence(input.lease, input.item, reply.postId, reply.message)) ids.add(reply.postId);
        }
      } else {
        const verified = await verifyDevMmThreadReplies({ source: input.source, env: input.env,
          authorId: input.item.authorId, principalId: input.item.principalId, replies, readIdentity: input.readIdentity,
          renew: async () => await input.store.renew(input.lease) });
        for (const reply of verified) ids.add(reply.postId);
      }
      const filtered = context.filter((entry) => entry.role !== "BOT" || ids.has(entry.postId));
      const augmented: typeof filtered = [];
      const publicRoots = new Set<string>();
      for (const entry of filtered) {
        if (entry.role === "BOT" && entry.origin?.sourceKind === "PUBLIC" &&
          await input.store.hasDeliveredThreadRoot(input.lease, entry.origin.sourcePostId, input.item.authorId)) {
          const source = await readDevMmPollVerifiedSource({ postId: entry.origin.sourcePostId,
            authorId: input.item.authorId, fetchPage: input.fetchPublicPage });
          const root = source?.rootId ? await readDevMmPollThreadRoot({ postId: source.postId,
            authorId: input.item.authorId, message: source.message, fetchPage: input.fetchPublicPage }) : source;
          if (root && !publicRoots.has(root.postId) &&
            await input.store.hasDeliveredThreadRoot(input.lease, root.postId, input.item.authorId)) {
            publicRoots.add(root.postId);
            augmented.push({ postId: root.postId, role: "USER", message: root.message, rootId: "",
              origin: { sourceKind: "PUBLIC", sourcePostId: root.postId } });
          }
        }
        augmented.push(entry);
      }
      while (augmented.length > 1) {
        try { parseDevMmDirectMessages(augmented.map(({ role, message }) => ({ role, message }))); break; }
        catch { augmented.shift(); }
      }
      parseDevMmDirectMessages(augmented.map(({ role, message }) => ({ role, message })));
      return augmented;
    };
    const context = await readContext();
    if (!context) {
      console.log("DEV_MM_CONTEXT stage=DIRECT code=CONTEXT_UNAVAILABLE");
      await input.store.finishDirect(input.lease, input.item, "SKIPPED");
      return 0;
    }
    const current = context.at(-1)!;
    const clarification = await input.store.directClarificationState(input.lease, input.item, current.rootId);
    if (clarification === "WAIT") {
      console.log("DEV_MM_CONTEXT stage=DIRECT code=WAIT");
      await input.store.deferDirect(input.lease, input.item);
      return 0;
    }
    if (clarification === "CONSUMED") {
      console.log("DEV_MM_CONTEXT stage=DIRECT code=CONSUMED");
      await input.store.finishDirect(input.lease, input.item, "SKIPPED");
      return 0;
    }
    if (agentEnabled) {
      const authorize = async () => {
        const authority = await input.source.transaction((manager) => currentDevMmPollReadAuthority(manager, input.env, input.item.authorId, ["INTERNAL"]));
        return authority.state === "ALLOWED" && authority.principalId === input.item.principalId;
      };
      if (!(await authorize())) {
        await input.store.finishDirect(input.lease, input.item, "SKIPPED");
        return 0;
      }
      const createAuthority = input.createContext ? await input.source.transaction((manager) =>
        currentDevMmPollCreateAuthority(manager, input.env, input.item.authorId, ["INTERNAL"])) : undefined;
      const creation = createAuthority?.state === "ALLOWED" && createAuthority.principalId === input.item.principalId
        ? input.createContext?.({ authorId: input.item.authorId, principalId: input.item.principalId,
          channelId: input.item.channelId, fetchPage: reader.page, renew: async () => await input.store.renew(input.lease) })
        : undefined;
      if (creation) {
        const confirmed = await processDevMmCreateConfirmation({ ...input.item, fetchPage: reader.page,
          store: creation.store, enqueue: creation.enqueue });
        if (confirmed.state === "QUEUED") {
          const delivered = await deliverDevMmDirect({ ...input, text: "Подтверждение получено. Создание задачи поставлено в очередь.",
            beforeSend: authorize });
          if (delivered.code === "DENIED") await input.store.deferDirect(input.lease, input.item);
          return delivered.retryAfterMs;
        }
      }
      let text = "Не удалось обработать запрос через Hermes. Попробуйте позже.";
      let revalidate: (() => Promise<void>) | undefined;
      let evidence: DevMmAgentEvidence | undefined;
      let presentation: Awaited<ReturnType<typeof prepareDevMmCreatePresentation>> | undefined;
      try {
        if (!input.agentModel || !input.agentSearch) throw new Error("DEV_MM_AGENT_UNAVAILABLE");
        if (!(await authorize()) || JSON.stringify(await readContext()) !== JSON.stringify(context))
          throw new Error("DEV_MM_AGENT_CONTEXT_CHANGED");
        const messages = context.map((entry) => ({ role: entry.role === "USER" ? "user" as const : "assistant" as const, content: entry.message }));
        const inherited: DevMmAgentReadEvidence[] = [];
        for (const entry of context.filter((candidate) => candidate.role === "BOT")) {
          const reads = await input.store.readAgentEvidence(input.lease, input.item, entry.postId, entry.message);
          if (!reads) throw new Error("DEV_MM_AGENT_CONTEXT_CHANGED");
          for (const read of reads) if (!inherited.some((candidate) => JSON.stringify(candidate) === JSON.stringify(read))) inherited.push(read);
        }
        console.log(`DEV_MM_AGENT_CONTEXT scope=DIRECT users=${messages.filter((entry) => entry.role === "user").length} bots=${messages.filter((entry) => entry.role === "assistant").length} reads=${inherited.length}`);
        const prepared = await createDevMmPreparedAgentBridge({ model: input.agentModel, search: input.agentSearch,
          authorize, renew: async () => { await input.store.renew(input.lease); },
          ...(creation ? { creationReadSkills: creation.runtime.readSkills, creationProposal: creation.runtime.proposal } : {}) })(messages, inherited);
        text = prepared.answer;
        revalidate = prepared.revalidate;
        if (prepared.proposal && creation) {
          presentation = await prepareDevMmCreatePresentation({ draft: prepared.proposal, channelId: input.item.channelId,
            sourcePostId: input.item.postId, expiresAt: new Date((input.clock ?? Date.now)() + 600_000),
            revalidate: creation.runtime.revalidate, store: creation.store });
          text = presentation.text;
        } else evidence = { answer: text, reads: prepared.evidence };
        console.log("DEV_MM_AGENT stage=DIRECT code=OK");
      } catch (error) { console.log(`DEV_MM_AGENT stage=DIRECT code=${devMmAgentFailure(error)}`); }
      const delivered = await deliverDevMmDirect({ ...input, text,
        ...(presentation ? { onDeliveredPost: presentation.onDeliveredPost } : {}),
        ...(evidence ? { origin: { sourceKind: "DIRECT" as const, sourcePostId: input.item.postId }, agentEvidence: evidence } : {}),
        beforeSend: async () => {
        try {
          if (!(await authorize()) || JSON.stringify(await readContext()) !== JSON.stringify(context) ||
            await input.store.directClarificationState(input.lease, input.item, current.rootId) !== "NONE") return false;
          if (revalidate) await revalidate();
          if (presentation && !(await presentation.beforeSend())) return false;
          return await authorize();
        } catch { return false; }
      } });
      console.log(`DEV_MM_CONTEXT stage=DIRECT_DELIVERY code=${delivered.code}`);
      if (delivered.code === "DENIED") await input.store.deferDirect(input.lease, input.item);
      return delivered.retryAfterMs;
    }
    let planned: Promise<DevMmDirectPlan> | undefined;
    const answerInput = { ...input, context, planDirect: async (messages: DevMmDirectMessage[]) => {
      planned ??= Promise.resolve().then(async () => {
        const plan = await input.planDirect(messages);
        console.log(`DEV_MM_CONTEXT stage=DIRECT_PLAN code=${plan.action}`);
        return plan;
      });
      return await planned;
    } };
    const answer = await answerDevMmDirect(answerInput);
    if (answer.state === "DENIED") {
      console.log("DEV_MM_CONTEXT stage=DIRECT code=DENIED");
      await input.store.finishDirect(input.lease, input.item, "SKIPPED");
      return 0;
    }
    const delivered = await deliverDevMmDirect({
      ...input,
      text: answer.text,
      ...(answer.origin ? { origin: answer.origin } : {}),
      beforeSend: async () => {
        const currentContext = await readContext();
        if (JSON.stringify(currentContext) !== JSON.stringify(context)) return false;
        if (await input.store.directClarificationState(input.lease, input.item, current.rootId) !== "NONE") return false;
        return JSON.stringify(await answerDevMmDirect({ ...answerInput, context: currentContext! })) === JSON.stringify(answer);
      },
    });
    console.log(`DEV_MM_CONTEXT stage=DIRECT_DELIVERY code=${delivered.code}`);
    if (delivered.code === "DENIED") await input.store.deferDirect(input.lease, input.item);
    return delivered.retryAfterMs;
  } finally {
    reader.close();
  }
}
