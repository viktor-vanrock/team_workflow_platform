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
    const query = args && typeof args === "object" && "assigneeQuery" in args ? args.assigneeQuery : undefined;
    const grounded = typeof query !== "string" || (query.trim().length >= 2 && input.messages.some((message) =>
      message.role === "user" && "content" in message && typeof message.content === "string" &&
      message.content.toLocaleLowerCase("ru").includes(query.toLocaleLowerCase("ru"))));
    const result = grounded ? await input.runtime.proposal.skill.execute(args) : { state: "ASSIGNEE_CONTEXT_REQUIRED" };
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
  const assigneeSearch = reads.filter((read) => read.name === "find_awp_task_assignees").at(-1)?.result;
  const searchState = assigneeSearch && typeof assigneeSearch === "object" && "state" in assigneeSearch
    ? assigneeSearch.state : undefined;
  const candidates = assigneeSearch && typeof assigneeSearch === "object" && "candidates" in assigneeSearch &&
    Array.isArray(assigneeSearch.candidates) ? assigneeSearch.candidates : undefined;
  const answer = preparationState === "ASSIGNEE_CONTEXT_REQUIRED" ? "Уточните имя или логин исполнителя. Задача ещё не создана."
    : preparationState === "AMBIGUOUS" ? "Исполнитель найден неоднозначно. Уточните его логин. Задача ещё не создана."
    : preparationState === "ASSIGNEE_UNBOUND" ? "Не удалось подтвердить Jira-аккаунт исполнителя. Укажите другого исполнителя или напишите, что исполнитель не нужен. Задача ещё не создана."
      : preparationState === "ASSIGNEE_CHANGED" ? "Данные исполнителя изменились. Уточните его логин. Задача ещё не создана."
        : searchState === "TOO_MANY" || (searchState === "OK" && candidates && candidates.length > 1)
          ? "Исполнитель найден неоднозначно. Уточните его логин. Задача ещё не создана."
          : searchState === "OK" && candidates && candidates.length === 0
            ? "Исполнитель не найден. Уточните его имя или логин либо напишите, что исполнитель не нужен. Задача ещё не создана."
            : "Задача ещё не создана. Для подготовки нужны название, описание и исполнитель либо явное указание, что исполнитель не нужен. Если всё уже указано, попробуйте повторить запрос.";
  return { answer,
    revalidate, ...(proposal ? { proposal } : {}) };
}
