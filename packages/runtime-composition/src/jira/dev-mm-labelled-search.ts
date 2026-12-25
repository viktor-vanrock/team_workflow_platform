export type DevMmLabelledIssue = {
  key: string;
  summary: string;
  status: string;
  assignee: { login: string; displayName: string } | null;
};

export type DevMmLabelledSearchInput = {
  key?: string;
  assignee?: string;
  startAt?: number;
};

export type DevMmLabelledSearchResult = {
  issues: DevMmLabelledIssue[];
  nextStartAt: number | null;
  hasMore: boolean;
};

export function createDevMmLabelledSearch(input: {
  authorize: () => Promise<boolean>;
  search: (query: {
    jql: string;
    fields: string;
    startAt: number;
    maxResults: number;
  }) => Promise<unknown>;
}) {
  return async (request: DevMmLabelledSearchInput): Promise<DevMmLabelledSearchResult> => {
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => !["key", "assignee", "startAt"].includes(key)) ||
      (request.key !== undefined &&
        (typeof request.key !== "string" ||
          !/^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/u.test(request.key))) ||
      (request.assignee !== undefined &&
        (typeof request.assignee !== "string" ||
          !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(request.assignee))) ||
      (request.startAt !== undefined &&
        (!Number.isSafeInteger(request.startAt) || request.startAt < 0 || request.startAt > 10000))
    )
      throw new Error("DEV_MM_JIRA_SEARCH_INPUT_INVALID");
    if (!(await input.authorize())) throw new Error("DEV_MM_JIRA_SEARCH_DENIED");
    const terms = ['labels = "awp"'];
    if (request.key) terms.push(`key = "${request.key}"`);
    if (request.assignee) terms.push(`assignee = "${request.assignee}"`);
    const startAt = request.startAt ?? 0;
    const raw = await input.search({
      jql: `${terms.join(" AND ")} ORDER BY key ASC`,
      fields: "summary,status,assignee,labels",
      startAt,
      maxResults: 50,
    });
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new Error("DEV_MM_JIRA_SEARCH_RESPONSE_INVALID");
    const response = raw as Record<string, unknown>;
    if (
      !Array.isArray(response.issues) ||
      response.issues.length > 50 ||
      response.startAt !== startAt ||
      !Number.isSafeInteger(response.total) ||
      (response.total as number) < startAt + response.issues.length ||
      (response.issues.length === 0 && (response.total as number) > startAt)
    )
      throw new Error("DEV_MM_JIRA_SEARCH_RESPONSE_INVALID");
    const issues = response.issues.map((entry): DevMmLabelledIssue => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry))
        throw new Error("DEV_MM_JIRA_SEARCH_RESPONSE_INVALID");
      const issue = entry as Record<string, unknown>;
      const fields = issue.fields as Record<string, unknown> | undefined;
      const status = fields?.status as Record<string, unknown> | undefined;
      const assignee = fields?.assignee as Record<string, unknown> | null | undefined;
      if (
        typeof issue.key !== "string" ||
        !/^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/u.test(issue.key) ||
        (request.key !== undefined && issue.key !== request.key) ||
        !fields ||
        typeof fields !== "object" ||
        !Array.isArray(fields.labels) ||
        !fields.labels.includes("awp") ||
        typeof fields.summary !== "string" ||
        fields.summary.length > 4000 ||
        !status ||
        typeof status.name !== "string" ||
        status.name.length > 256 ||
        (assignee !== null &&
          (!assignee ||
            typeof assignee.name !== "string" ||
            !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(assignee.name) ||
            typeof assignee.displayName !== "string" ||
            assignee.displayName.length > 256)) ||
        (request.assignee !== undefined &&
          (!assignee || (assignee.name as string).toLowerCase() !== request.assignee.toLowerCase()))
      )
        throw new Error("DEV_MM_JIRA_SEARCH_RESPONSE_INVALID");
      return {
        key: issue.key,
        summary: fields.summary,
        status: status.name,
        assignee:
          assignee === null
            ? null
            : { login: assignee!.name as string, displayName: assignee!.displayName as string },
      };
    });
    if (!(await input.authorize())) throw new Error("DEV_MM_JIRA_SEARCH_DENIED");
    const visible: DevMmLabelledIssue[] = [];
    for (const issue of issues) {
      const candidate = [...visible, issue];
      if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > 6000) break;
      visible.push(issue);
    }
    if (issues.length && !visible.length) throw new Error("DEV_MM_JIRA_ISSUE_TOO_LARGE");
    const next = startAt + visible.length;
    return {
      issues: visible,
      nextStartAt: next < (response.total as number) && next <= 10000 ? next : null,
      hasMore: next < (response.total as number),
    };
  };
}
