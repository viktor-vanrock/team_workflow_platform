import {
  createDevMmLabelledSearch,
  type DevMmLabelledIssue,
  type DevMmLabelledSearchInput,
} from "../jira/dev-mm-labelled-search.ts";
import type { DevMmAgentTool } from "./dev-mm-agent.ts";

export const devMmJiraToolDefinition: Omit<DevMmAgentTool, "execute"> = {
  name: "search_awp_jira_tasks",
  description:
    "Search Jira tasks labelled awp. Optional exact Jira issue key, assignee login or assigneeName substring. assigneeName matches the display name literally, ignoring case; choose a suitable substring yourself, and clarify ambiguous matches. Each name search scans a bounded number of pages. Use nextStartAt for the next page; if hasMore is true, results are incomplete even when issues is empty. Never present incomplete results as exhaustive. Returns task summaries, statuses and assignees, not other Jira data.",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      key: { type: "string", description: "Exact Jira issue key" },
      assignee: { type: "string", description: "Exact Jira assignee login, not a display name" },
      assigneeName: { type: "string", description: "Literal case-insensitive substring of Jira assignee display name" },
      startAt: { type: "integer", minimum: 0, maximum: 10000 },
    },
  },
};

export function createDevMmJiraSkill(
  input: Parameters<typeof createDevMmLabelledSearch>[0],
): DevMmAgentTool {
  const search = createDevMmLabelledSearch(input);
  return {
    ...devMmJiraToolDefinition,
    execute: async (args) => {
      if (!args || typeof args !== "object" || Array.isArray(args))
        throw new Error("DEV_MM_JIRA_SEARCH_INPUT_INVALID");
      const { assigneeName, ...query } = args as DevMmLabelledSearchInput & { assigneeName?: unknown };
      if (assigneeName === undefined) return await search(query);
      if (typeof assigneeName !== "string" || assigneeName.trim().length < 2 ||
        assigneeName.length > 128 || /[\p{Cc}\p{Cf}]/u.test(assigneeName))
        throw new Error("DEV_MM_JIRA_SEARCH_INPUT_INVALID");
      const name = assigneeName.trim().normalize("NFKC").toLocaleLowerCase("ru");
      const issues: DevMmLabelledIssue[] = [];
      let startAt = query.startAt ?? 0;
      for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
        const page = await search({ ...query, startAt });
        for (const [index, issue] of page.issues.entries()) {
          if (!issue.assignee?.displayName.normalize("NFKC").toLocaleLowerCase("ru").includes(name)) continue;
          if (Buffer.byteLength(JSON.stringify([...issues, issue]), "utf8") > 6000)
            return { issues, nextStartAt: startAt + index <= 10000 ? startAt + index : null, hasMore: true };
          issues.push(issue);
        }
        if (!page.hasMore || page.nextStartAt === null)
          return { issues, nextStartAt: page.nextStartAt, hasMore: page.hasMore };
        startAt = page.nextStartAt;
      }
      return { issues, nextStartAt: startAt, hasMore: true };
    },
  };
}
