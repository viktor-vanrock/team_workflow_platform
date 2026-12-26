import { createHash } from "node:crypto";

import {
  type DevMmAgentMessage,
  type DevMmAgentModel,
  type DevMmAgentTool,
  runDevMmAgent,
} from "../hermes/dev-mm-agent.ts";
import { createDevMmJiraSkill } from "../hermes/dev-mm-jira-skill.ts";
import type { createDevMmLabelledSearch } from "../jira/dev-mm-labelled-search.ts";
import type { createDevMmCreateProposalSkill } from "./dev-mm-create-proposal-skill.ts";
import { devMmAgentFailure } from "./dev-mm-poll-diagnostics.ts";

export type DevMmAgentReadEvidence = { args: unknown; resultDigest: string; skill?: string };

function resultDigest(result: unknown): string {
  return createHash("sha256").update(JSON.stringify(result)).digest("hex");
}

function creationStatusMessage(result: unknown): string {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("DEV_MM_CREATE_STATUS_INVALID");
  const status = result as Record<string, unknown>;
  if (status.state === "CREATED" && Object.keys(status).sort().join(",") === "issueKey,state" &&
    typeof status.issueKey === "string" && /^RNDB2C-[1-9][0-9]{0,15}$/u.test(status.issueKey))
    return `Задача создана: ${status.issueKey}.`;
  if (Object.keys(status).join(",") !== "state") throw new Error("DEV_MM_CREATE_STATUS_INVALID");
  switch (status.state) {
    case "NOT_FOUND": return "Подтверждённых запросов на создание задачи не найдено.";
    case "QUEUED": return "Запрос на создание задачи находится в очереди. Задача ещё не подтверждена как созданная.";
    case "DISPATCHING": return "Создание задачи выполняется. Результат пока не подтверждён.";
    case "NOT_SENT": return "Запрос на создание задачи не был отправлен в Jira.";
    case "AMBIGUOUS": return "Не удалось подтвердить результат создания: задача могла быть создана. Не отправляйте запрос повторно до проверки.";
    default: throw new Error("DEV_MM_CREATE_STATUS_INVALID");
  }
}

export function createDevMmPreparedAgentBridge(input: {
  model: DevMmAgentModel;
  search: Parameters<typeof createDevMmLabelledSearch>[0]["search"];
  authorize: () => Promise<boolean>;
  renew: () => Promise<void>;
  creationReadSkills?: readonly DevMmAgentTool[];
  creationProposal?: ReturnType<typeof createDevMmCreateProposalSkill>;
}) {
  const authorize = async () => {
    await input.renew();
    return await input.authorize();
  };
  return async (messages: readonly DevMmAgentMessage[], inherited: readonly DevMmAgentReadEvidence[] = []) => {
    const jira = createDevMmJiraSkill({ search: input.search, authorize });
    const creation = input.creationReadSkills ?? [];
    const allowedCreationNames = new Set(["get_task_creation_options", "find_awp_task_assignees", "get_my_latest_task_creation_status"]);
    if (creation.some((skill) => !allowedCreationNames.has(skill.name)) ||
      new Set(creation.map((skill) => skill.name)).size !== creation.length)
      throw new Error("DEV_MM_AGENT_TOOLS_INVALID");
    const skills = new Map([jira, ...creation].map((skill) => [skill.name, skill]));
    if (inherited.length > 64 || inherited.some((read) => !read || typeof read !== "object" ||
      !/^[a-f0-9]{64}$/u.test(read.resultDigest) ||
      (read.skill !== undefined && (typeof read.skill !== "string" || !skills.has(read.skill)))))
      throw new Error("DEV_MM_AGENT_EVIDENCE_INVALID");
    const reads: DevMmAgentReadEvidence[] = structuredClone(inherited) as DevMmAgentReadEvidence[];
    let creationStatus: string | undefined;
    const trackedSkills = [...skills.values()].map((skill) => ({
      ...skill,
      execute: async (args: unknown) => {
        try {
          if (reads.length >= 64) throw new Error("DEV_MM_AGENT_EVIDENCE_LIMIT");
          const result = await skill.execute(args);
          if (skill.name === "get_my_latest_task_creation_status") creationStatus = creationStatusMessage(result);
          reads.push({ args: structuredClone(args), resultDigest: resultDigest(result),
            ...(skill.name === jira.name ? {} : { skill: skill.name }) });
          console.log("DEV_MM_AGENT_FLOW stage=JIRA code=OK");
          return result;
        } catch (error) {
          console.log(`DEV_MM_AGENT_FLOW stage=JIRA code=${devMmAgentFailure(error)}`);
          throw error;
        }
      },
    }));
    if (input.creationProposal) trackedSkills.push(input.creationProposal.skill);
    if (!(await authorize())) throw new Error("DEV_MM_AGENT_ACCESS_DENIED");
    const revalidate = async () => {
      try {
        for (const read of reads) {
          const current = await skills.get(read.skill ?? jira.name)!.execute(read.args);
          if (resultDigest(current) !== read.resultDigest) throw new Error("DEV_MM_AGENT_JIRA_CHANGED");
        }
        if (input.creationProposal && !(await input.creationProposal.revalidate()))
          throw new Error("DEV_MM_AGENT_JIRA_CHANGED");
        if (!(await authorize())) throw new Error("DEV_MM_AGENT_ACCESS_DENIED");
        console.log("DEV_MM_AGENT_FLOW stage=RECHECK code=OK");
      } catch (error) {
        console.log(`DEV_MM_AGENT_FLOW stage=RECHECK code=${devMmAgentFailure(error)}`);
        throw error;
      }
    };
    let modelMessages = messages;
    if (reads.length) {
      try {
        await revalidate();
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "DEV_MM_AGENT_JIRA_CHANGED") throw error;
        reads.length = 0;
        modelMessages = messages.filter((entry) => entry.role === "user");
        console.log("DEV_MM_AGENT_FLOW stage=CONTEXT code=JIRA_CHANGED");
      }
    }
    const answer = await runDevMmAgent({
      messages: modelMessages,
      tools: trackedSkills,
      model: async (request) => {
        try {
          const response = await input.model(request);
          console.log(`DEV_MM_AGENT_FLOW stage=MODEL code=${"answer" in response ? "ANSWER" : "TOOL"}`);
          return response;
        } catch (error) {
          console.log(`DEV_MM_AGENT_FLOW stage=MODEL code=${devMmAgentFailure(error)}`);
          throw error;
        }
      },
      signal: AbortSignal.timeout(60000),
    });
    await revalidate();
    const proposal = input.creationProposal?.proposal();
    return { answer: creationStatus ?? answer, revalidate, evidence: structuredClone(reads), ...(proposal ? { proposal } : {}) };
  };
}

export function createDevMmAgentBridge(input: Parameters<typeof createDevMmPreparedAgentBridge>[0]) {
  const prepare = createDevMmPreparedAgentBridge(input);
  return async (messages: readonly DevMmAgentMessage[]): Promise<string> => (await prepare(messages)).answer;
}
