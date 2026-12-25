import { createHash } from "node:crypto";

import {
  type DevMmAgentMessage,
  type DevMmAgentModel,
  runDevMmAgent,
} from "../hermes/dev-mm-agent.ts";
import { createDevMmJiraSkill } from "../hermes/dev-mm-jira-skill.ts";
import type { createDevMmLabelledSearch } from "../jira/dev-mm-labelled-search.ts";
import { devMmAgentFailure } from "./dev-mm-poll-diagnostics.ts";

export type DevMmAgentReadEvidence = { args: unknown; resultDigest: string };

function resultDigest(result: unknown): string {
  return createHash("sha256").update(JSON.stringify(result)).digest("hex");
}

export function createDevMmPreparedAgentBridge(input: {
  model: DevMmAgentModel;
  search: Parameters<typeof createDevMmLabelledSearch>[0]["search"];
  authorize: () => Promise<boolean>;
  renew: () => Promise<void>;
}) {
  const authorize = async () => {
    await input.renew();
    return await input.authorize();
  };
  return async (messages: readonly DevMmAgentMessage[], inherited: readonly DevMmAgentReadEvidence[] = []) => {
    const jira = createDevMmJiraSkill({ search: input.search, authorize });
    if (inherited.length > 64 || inherited.some((read) => !read || typeof read !== "object" ||
      !/^[a-f0-9]{64}$/u.test(read.resultDigest))) throw new Error("DEV_MM_AGENT_EVIDENCE_INVALID");
    const reads: DevMmAgentReadEvidence[] = structuredClone(inherited) as DevMmAgentReadEvidence[];
    const trackedJira = {
      ...jira,
      execute: async (args: unknown) => {
        try {
          const result = await jira.execute(args);
          if (reads.length >= 64) throw new Error("DEV_MM_AGENT_EVIDENCE_LIMIT");
          reads.push({ args: structuredClone(args), resultDigest: resultDigest(result) });
          console.log("DEV_MM_AGENT_FLOW stage=JIRA code=OK");
          return result;
        } catch (error) {
          console.log(`DEV_MM_AGENT_FLOW stage=JIRA code=${devMmAgentFailure(error)}`);
          throw error;
        }
      },
    };
    if (!(await authorize())) throw new Error("DEV_MM_AGENT_ACCESS_DENIED");
    const revalidate = async () => {
      try {
        for (const read of reads) {
          const current = await jira.execute(read.args);
          if (resultDigest(current) !== read.resultDigest) throw new Error("DEV_MM_AGENT_JIRA_CHANGED");
        }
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
      tools: [trackedJira],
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
    return { answer, revalidate, evidence: structuredClone(reads) };
  };
}

export function createDevMmAgentBridge(input: Parameters<typeof createDevMmPreparedAgentBridge>[0]) {
  const prepare = createDevMmPreparedAgentBridge(input);
  return async (messages: readonly DevMmAgentMessage[]): Promise<string> => (await prepare(messages)).answer;
}
