import { isDeepStrictEqual } from "node:util";

import { type DevMmAgentMessage, type DevMmAgentModel, runDevMmAgent } from "../hermes/dev-mm-agent.ts";
import type { createDevMmCreateRuntime } from "./dev-mm-create-runtime.ts";

export async function runDevMmCreateThreadAgent(input: {
  messages: readonly DevMmAgentMessage[];
  model: DevMmAgentModel;
  runtime: ReturnType<typeof createDevMmCreateRuntime>;
  authorize: () => Promise<boolean>;
}) {
  const reads: { name: string; args: unknown; result: unknown }[] = [];
  const readSkills = input.runtime.readSkills.filter((skill) =>
    skill.name === "get_task_creation_options" || skill.name === "find_awp_task_assignees");
  const skills = readSkills.map((skill) => ({ ...skill, execute: async (args: unknown) => {
    if (reads.length >= 32 || !(await input.authorize())) throw new Error("DEV_MM_CREATE_THREAD_ACCESS_DENIED");
    const result = await skill.execute(args);
    reads.push({ name: skill.name, args: structuredClone(args), result: structuredClone(result) });
    return result;
  } }));
  let preparationState: string | undefined;
  const proposalSkill = { ...input.runtime.proposal.skill, execute: async (args: unknown) => {
    const result = await input.runtime.proposal.skill.execute(args);
    preparationState = result && typeof result === "object" && "state" in result && typeof result.state === "string"
      ? result.state : undefined;
    return result;
  } };
  if (!(await input.authorize())) throw new Error("DEV_MM_CREATE_THREAD_ACCESS_DENIED");
  await runDevMmAgent({ messages: input.messages, tools: [...skills, proposalSkill],
    model: input.model, signal: AbortSignal.timeout(60000) });
  const revalidate = async () => {
    if (!(await input.authorize())) return false;
    for (const read of reads) {
      const skill = readSkills.find((candidate) => candidate.name === read.name);
      if (!skill || !isDeepStrictEqual(await skill.execute(read.args), read.result)) return false;
    }
    return await input.runtime.proposal.revalidate() && await input.authorize();
  };
  if (!(await revalidate())) throw new Error("DEV_MM_CREATE_THREAD_CONTEXT_CHANGED");
  const proposal = input.runtime.proposal.proposal();
  const answer = preparationState === "AMBIGUOUS" ? "Исполнитель найден неоднозначно. Уточните его логин. Задача ещё не создана."
    : preparationState === "ASSIGNEE_UNBOUND" ? "У исполнителя нет подтверждённой привязки Jira. Укажите другого исполнителя или напишите, что исполнитель не нужен. Задача ещё не создана."
      : preparationState === "ASSIGNEE_CHANGED" ? "Данные исполнителя изменились. Уточните его логин. Задача ещё не создана."
        : "Задача ещё не создана. Для подготовки укажите название, описание и исполнителя или напишите, что исполнитель не нужен. Если исполнитель указан неоднозначно, уточните его логин. Если предпросмотр уже показан, подтвердите словами «создай задачу».";
  return { answer,
    revalidate, ...(proposal ? { proposal } : {}) };
}
