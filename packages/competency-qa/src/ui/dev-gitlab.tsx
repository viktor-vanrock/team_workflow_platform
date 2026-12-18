import { useState } from "react";

import { Alert, Box, Button, Stack, TextField, Typography } from "@awp/platform-ui";

import type { QaBrowserApiContext } from "./intake.tsx";

type GitLabResult = {
  incomplete: boolean;
  matches: {
    iid: string;
    title: string;
    sourceBranch: string;
    state: string;
    url: string;
    author: { name: string; username: string };
    latestCommitAuthor: { name: string; username: string | null } | null;
    commits: { sha: string; message: string }[];
    commitsIncomplete: boolean;
    pipeline: { status: string } | null;
    pipelinesIncomplete: boolean;
  }[];
};

export function DevGitLabSection(props: Readonly<QaBrowserApiContext & { workItemId: string }>) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<GitLabResult>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const search = async () => {
    setLoading(true);
    setError(false);
    setResult(undefined);
    try {
      const headers = new Headers({ "content-type": "application/json" });
      if (!props.request) headers.set("authorization", `Bearer ${props.accessToken}`);
      const base = `/api/v1/workspaces/${encodeURIComponent(props.workspaceId)}/projects/${encodeURIComponent(props.projectId)}`;
      const response = await (props.request ?? fetch)(
        `${props.apiUrl}${base}/work-items/${encodeURIComponent(props.workItemId)}/qa/gitlab-search`,
        { method: "POST", headers, body: JSON.stringify({ query }) },
      );
      if (!response.ok) throw new Error("unavailable");
      setResult((await response.json()) as GitLabResult);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  };
  return (
    <Stack spacing={2} component="section" aria-label="GitLab">
      <Typography variant="h5" component="h2">
        GitLab
      </Typography>
      <Typography>Укажите ключ задачи разработки или ссылку на merge request.</Typography>
      <TextField
        label="Ключ задачи разработки или ссылка на MR"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        fullWidth
      />
      <Box>
        <Button onClick={() => void search()} disabled={loading || !query.trim()}>
          {loading ? "Ищем…" : "Найти MR"}
        </Button>
      </Box>
      {error && (
        <Alert severity="error">
          Не удалось найти данные GitLab. Проверьте ключ или ссылку и повторите поиск.
        </Alert>
      )}
      {result?.incomplete && (
        <Alert severity="warning">Поиск неполный: показаны не более 60 MR.</Alert>
      )}
      {result && result.matches.length === 0 && <Typography>Merge request не найден.</Typography>}
      {result?.matches.map((mr) => (
        <Box key={mr.iid} component="article">
          <Typography variant="h6">
            <a href={mr.url} target="_blank" rel="noopener noreferrer">
              {mr.title}
            </a>
          </Typography>
          <Typography>
            Ветка: {mr.sourceBranch} · Состояние: {mr.state}
          </Typography>
          <Typography>
            Автор MR: {mr.author.name} (@{mr.author.username})
          </Typography>
          <Typography>
            Автор последнего коммита:{" "}
            {mr.latestCommitAuthor
              ? `${mr.latestCommitAuthor.name} (${mr.latestCommitAuthor.username ? `@${mr.latestCommitAuthor.username}` : "логин недоступен"})`
              : "недоступен"}
          </Typography>
          <Typography>Pipeline: {mr.pipeline?.status ?? "нет данных"}</Typography>
          {mr.pipelinesIncomplete && <Typography>Список pipelines неполный.</Typography>}
          <Typography>Коммиты:</Typography>
          {mr.commits.length === 0 && <Typography>Нет данных.</Typography>}
          {mr.commits.map((commit) => (
            <Typography key={commit.sha} variant="body2">
              {commit.sha} — {commit.message}
            </Typography>
          ))}
          {mr.commitsIncomplete && <Typography>Список коммитов неполный.</Typography>}
        </Box>
      ))}
    </Stack>
  );
}
