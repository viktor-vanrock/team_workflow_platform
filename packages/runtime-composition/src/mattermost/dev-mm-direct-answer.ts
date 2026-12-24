import type { DataSource } from "typeorm";

import { type DevMmTaskFacts } from "../hermes/dev-mm-chat.ts";
import { devMmLoginInMessage, parseDevMmClassifierResponse } from "../hermes/dev-mm-classifier.ts";
import { type DevMmDirectMessage, type DevMmDirectPlan, parseDevMmDirectPlan } from "../hermes/dev-mm-tool-plan.ts";
import { isDevMmDirectChannelActive } from "./dev-mm-direct-authority.ts";
import type { DevMmDirectContextEntry } from "./dev-mm-direct-context.ts";
import { parseDevMmNamedExistenceQuestion } from "./dev-mm-live-assignee-flow.ts";
import { readDevMmPollThreadRoot, readDevMmPollVerifiedSource } from "./dev-mm-poll-page.ts";
import type { DevMmDirectChannel, DevMmDirectOrigin, DevMmPollLease, DevMmPollStore } from "./dev-mm-poll-store.ts";
import { answerDevMmThread } from "./dev-mm-thread-answer.ts";

const clarify = { state: "ANSWER" as const, text: "Уточните, о каких задачах и каком исполнителе вы спрашиваете." };

export async function answerDevMmDirect(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  store: Pick<DevMmPollStore, "renew" | "hasDeliveredThreadRoot" | "threadChoice" | "hasDeliveredDirectInput">;
  lease: DevMmPollLease;
  item: DevMmDirectChannel & { postId: string };
  context: DevMmDirectContextEntry[];
  classify: (message: string) => Promise<unknown>;
  planDirect: (history: DevMmDirectMessage[]) => Promise<DevMmDirectPlan>;
  fetchPublicPage: (page: number, perPage: number) => Promise<unknown>;
  readIdentity: (target: { connectionId: string; externalEntityId: string }) => Promise<{ login: string; displayName: string | null } | null>;
  readTask?: (target: { connectionId: string; externalEntityId: string }) => Promise<DevMmTaskFacts>;
}): Promise<
  | { state: "ANSWER"; text: string; origin?: DevMmDirectOrigin; evidence?: string }
  | { state: "DENIED" }
> {
  const current = input.context.at(-1);
  if (!current || current.postId !== input.item.postId || current.role !== "USER") return clarify;
  const requireActive = async () => {
    await input.store.renew(input.lease);
    const allowed = await input.source.transaction((manager) => isDevMmDirectChannelActive(manager, input.env, input.item));
    if (!allowed) throw new Error("DEV_MM_DIRECT_ACCESS_DENIED");
  };
  const classification = async (message: string) => {
    await requireActive();
    let value = await input.classify(message);
    if (value === "ASSIGNEE") value = parseDevMmNamedExistenceQuestion(message);
    const parsed = parseDevMmClassifierResponse(value);
    if (parsed.intent === "ASSIGNED_PERSON" &&
      !new RegExp(`(?<![\\p{L}\\p{N}_])${parsed.name}(?![\\p{L}\\p{N}_])`, "iu").test(message)) throw new Error("DEV_MM_DIRECT_CLASSIFICATION_INVALID");
    if (parsed.intent === "ASSIGNED_LOGIN" && !devMmLoginInMessage(message, parsed.login))
      throw new Error("DEV_MM_DIRECT_CLASSIFICATION_INVALID");
    return parsed;
  };
  const answerFrom = async (rootMessage: string, action: DevMmDirectPlan["action"],
    rootClassification: unknown, choice?: Awaited<ReturnType<DevMmPollStore["threadChoice"]>>, taskKey?: string) => {
    if (choice?.state === "UNAVAILABLE") return clarify;
    return await answerDevMmThread({
      source: input.source, env: input.env, authorId: input.item.authorId, principalId: input.item.principalId,
      rootMessage, message: current.message, classification: rootClassification, action,
      ...(taskKey ? { contextTaskKey: taskKey } : {}),
      ...(choice?.state === "SELECTED" ? { selectedChoice: choice.choice } : {}),
      readIdentity: input.readIdentity, ...(input.readTask ? { readTask: input.readTask } : {}),
      renew: async () => await input.store.renew(input.lease),
    });
  };
  const selfContained = async () => {
    const classified = await classification(current.message);
    let parsed: ReturnType<typeof parseDevMmClassifierResponse>;
    try { parsed = parseDevMmClassifierResponse(classified); } catch { return clarify; }
    if (parsed.intent !== "ASSIGNED_PERSON" && parsed.intent !== "ASSIGNED_LOGIN") return clarify;
    const result = await answerFrom(current.message, parsed.operation, classified);
    return result.state === "ANSWER"
      ? { ...result, origin: { sourceKind: "DIRECT" as const, sourcePostId: current.postId } }
      : result;
  };
  try {
    await requireActive();
    const messages = input.context.map(({ role, message }) => ({ role, message }));
    const plan = parseDevMmDirectPlan(await input.planDirect(messages), messages);
    if (plan.action === "INDEPENDENT") return await selfContained();
    if (plan.action === "CLARIFY" || plan.sourceIndex === undefined) return clarify;
    const selected = input.context[plan.sourceIndex];
    if (!selected || selected.postId === current.postId) return clarify;
    const origin: DevMmDirectOrigin = selected.role === "BOT"
      ? selected.origin ?? { sourceKind: "DIRECT", sourcePostId: "" }
      : { sourceKind: "DIRECT", sourcePostId: selected.postId };
    if (!origin.sourcePostId) return clarify;
    let rootMessage: string;
    let evidence: string | undefined;
    let choice: Awaited<ReturnType<DevMmPollStore["threadChoice"]>> | undefined;
    if (origin.sourceKind === "DIRECT") {
      const root = input.context.find((entry) => entry.postId === origin.sourcePostId && entry.role === "USER");
      if (!root || !(await input.store.hasDeliveredDirectInput(input.lease, input.item, root.postId))) return clarify;
      rootMessage = root.message;
    } else {
      if (!(await input.store.hasDeliveredThreadRoot(input.lease, origin.sourcePostId, input.item.authorId))) return clarify;
      const source = await readDevMmPollVerifiedSource({ postId: origin.sourcePostId, authorId: input.item.authorId, fetchPage: input.fetchPublicPage });
      if (!source) return clarify;
      const root = source.rootId ? await readDevMmPollThreadRoot({ postId: source.postId, authorId: input.item.authorId,
        message: source.message, fetchPage: input.fetchPublicPage }) : source;
      if (!root || !(await input.store.hasDeliveredThreadRoot(input.lease, root.postId, input.item.authorId))) return clarify;
      rootMessage = root.message;
      choice = await input.store.threadChoice(input.lease, root.postId, input.item.authorId, input.item.principalId);
      evidence = JSON.stringify({ source, root, choice });
    }
    let rootClassification: unknown;
    try { rootClassification = await classification(rootMessage); } catch { rootClassification = undefined; }
    const result = await answerFrom(rootMessage, plan.action, rootClassification, choice, plan.taskKey);
    return result.state === "ANSWER" ? { ...result, origin, ...(evidence ? { evidence } : {}) } : result;
  } catch {
    return clarify;
  }
}
