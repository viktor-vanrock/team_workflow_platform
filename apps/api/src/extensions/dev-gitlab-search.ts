const origin = "https://git.sberdevices.ru";
const api = `${origin}/api/v4/projects/141564/merge_requests`;
const project = 141564;
const canonicalMr =
  /^https:\/\/git\.sberdevices\.ru\/rndbtoc\/team-workflow-platform\/-\/merge_requests\/([1-9][0-9]*)$/u;
const sha = /^[a-f0-9]{40}$/u;
const email = /[^\s@]*@[^\s@]*/gu;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("DEV_GITLAB_INVALID_RESPONSE");
  return value as Record<string, unknown>;
}

function text(value: unknown, maximum = 500): string {
  if (typeof value !== "string") throw new Error("DEV_GITLAB_INVALID_RESPONSE");
  return value
    .replace(email, "[email скрыт]")
    .replace(/[\p{Cc}]/gu, " ")
    .slice(0, maximum);
}

async function get(fetcher: typeof fetch, path: string, signal: AbortSignal) {
  const response = await fetcher(path, { method: "GET", signal, redirect: "manual" });
  if (!response.ok) throw new Error("DEV_GITLAB_UNAVAILABLE");
  return { data: (await response.json()) as unknown, hasNext: response.headers.get("x-next-page") };
}

function id(value: unknown): string {
  const result = String(value);
  if (!/^[1-9][0-9]{0,14}$/u.test(result)) throw new Error("DEV_GITLAB_INVALID_RESPONSE");
  return result;
}

async function pages(fetcher: typeof fetch, path: string, signal: AbortSignal, query = "") {
  const items: unknown[] = [];
  let incomplete = false;
  for (let page = 1; page <= 3; page++) {
    const response = await get(
      fetcher,
      `${path}?${query}${query ? "&" : ""}page=${page}&per_page=20`,
      signal,
    );
    if (!Array.isArray(response.data) || response.data.length > 20)
      throw new Error("DEV_GITLAB_INVALID_RESPONSE");
    items.push(...(response.data as unknown[]));
    const hasNext =
      response.hasNext === null ? response.data.length === 20 : response.hasNext !== "";
    if (!hasNext) break;
    if (page === 3) incomplete = true;
  }
  return { items, incomplete };
}

export async function searchDevGitLab(fetcher: typeof fetch, input: string, signal: AbortSignal) {
  const value = input.trim();
  const url = canonicalMr.exec(value);
  if (!url && !/^[A-Za-z][A-Za-z0-9_]{0,31}-[1-9][0-9]{0,14}$/u.test(value))
    throw new Error("DEV_GITLAB_INPUT_INVALID");
  const found = url
    ? { items: [{ iid: url[1] }], incomplete: false }
    : await pages(
        fetcher,
        api,
        signal,
        new URLSearchParams({ search: value, in: "title", scope: "all", state: "all" }).toString(),
      );
  const matches = [];
  for (const candidate of found.items) {
    const iid = id(record(candidate).iid);
    const mr = record((await get(fetcher, `${api}/${iid}`, signal)).data);
    if (
      id(mr.iid) !== iid ||
      mr.project_id !== project ||
      mr.source_project_id !== project ||
      mr.target_project_id !== project
    )
      throw new Error("DEV_GITLAB_SCOPE_DENIED");
    const author = record(mr.author);
    const head = typeof mr.sha === "string" && sha.test(mr.sha) ? mr.sha : undefined;
    const commits = await pages(fetcher, `${api}/${iid}/commits`, signal);
    const normalized = commits.items.map((value) => {
      const commit = record(value);
      if (typeof commit.id !== "string" || !sha.test(commit.id))
        throw new Error("DEV_GITLAB_INVALID_RESPONSE");
      return {
        sha: commit.id,
        message: text(
          typeof commit.title === "string"
            ? commit.title.split(/\r?\n/u)[0]
            : String(commit.message ?? "").split(/\r?\n/u)[0],
        ),
        author: text(commit.author_name),
      };
    });
    const latest = normalized.find((commit) => commit.sha === head);
    const pipelines = await pages(fetcher, `${api}/${iid}/pipelines`, signal);
    const latestPipeline = pipelines.items.length ? record(pipelines.items[0]) : undefined;
    matches.push({
      iid,
      title: text(mr.title),
      sourceBranch: text(mr.source_branch),
      state: text(mr.state, 30),
      url: `${origin}/rndbtoc/team-workflow-platform/-/merge_requests/${iid}`,
      author: { name: text(author.name), username: text(author.username, 100) },
      latestCommitAuthor: latest ? { name: latest.author, username: null } : null,
      commits: normalized.map(({ sha: commitSha, message }) => ({ sha: commitSha, message })),
      commitsIncomplete: commits.incomplete,
      pipeline: latestPipeline ? { status: text(latestPipeline.status, 30) } : null,
      pipelinesIncomplete: pipelines.incomplete,
    });
  }
  return { matches, incomplete: found.incomplete };
}
