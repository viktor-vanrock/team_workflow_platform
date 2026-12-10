import { useCallback, useEffect, useRef, useState } from "react";

import { Alert, Button, Card, CardContent, Chip, formatRuDateTime, Stack, Typography } from "@awp/platform-ui";

import type { WorkspaceProject } from "./navigation.ts";

interface Draft {
  readonly draftId: string;
  readonly title: string;
  readonly createdAt: string;
  readonly projectId: string;
  readonly projectKey: string;
}

export function OwnQaDrafts(props: {
  apiUrl: string;
  accessToken: string;
  workspaceId: string;
  projects: readonly WorkspaceProject[];
  request?: (path: string, init?: RequestInit) => Promise<Response>;
  navigate: (url: string) => void;
  onConfirmed?: () => void;
}) {
  const [drafts, setDrafts] = useState<readonly Draft[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>();
  const confirming = useRef(false);
  const [revision, setRevision] = useState(0);
  const { apiUrl, accessToken, workspaceId, projects, request, onConfirmed } = props;
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const result: Draft[] = [];
      for (const project of projects) {
        if (!project.permissions?.includes("work-item.read")) {
          continue;
        }
        const response = await (request ?? fetch)(`${apiUrl}/api/v1/workspaces/${workspaceId}/projects/${project.projectId}/qa/drafts`, {
          headers: request ? {} : { authorization: `Bearer ${accessToken}` }, signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error("drafts");
        }
        const body = (await response.json()) as { items: Omit<Draft, "projectId" | "projectKey">[] };
        result.push(...body.items.map((item) => ({ ...item, projectId: project.projectId, projectKey: project.projectKey })));
      }
      return result;
    };
    void load().then((items) => { if (!controller.signal.aborted) { setDrafts(items); setError(""); } })
      .catch(() => { if (!controller.signal.aborted) { setError("Не удалось загрузить черновики. Обновите страницу."); } });
    return () => controller.abort();
  }, [apiUrl, accessToken, workspaceId, projects, request, revision]);
  const confirm = useCallback(async (draft: Draft) => {
    if (confirming.current) {
      return;
    }
    confirming.current = true;
    setBusy(draft.draftId);
    setError("");
    try {
      const response = await (request ?? fetch)(`${apiUrl}/api/v1/workspaces/${workspaceId}/projects/${draft.projectId}/intake-drafts/${draft.draftId}/qa-confirmation`, {
        method: "POST", headers: { ...(request ? {} : { authorization: `Bearer ${accessToken}` }), "content-type": "application/json", "idempotency-key": `qa-ui:${draft.draftId}` }, body: "{}",
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { code?: string };
        if (body.code === "QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED") {
          throw new Error("jira");
        }
        throw new Error("confirm");
      }
      setRevision((value) => value + 1);
      onConfirmed?.();
    } catch (cause) {
      setError(cause instanceof Error && cause.message === "jira" ? "Jira не подключена. Запрос сохранён как черновик, он в разделе «Запросы» → «Мои черновики»" : "Не удалось подтвердить черновик. Попробуйте ещё раз.");
    } finally { confirming.current = false; setBusy(undefined); }
  }, [accessToken, apiUrl, onConfirmed, request, workspaceId]);
  if (!drafts.length && !error) {
    return null;
  }
  return <Stack spacing={2} aria-label="Мои черновики">
    {drafts.length > 0 && <Typography variant="h5" component="h2">Мои черновики</Typography>}
    {error && <Alert severity="error">{error}</Alert>}
    {drafts.map((draft) => <Card key={`${draft.projectId}:${draft.draftId}`}><CardContent><Stack spacing={1}>
      <Typography variant="h6">{draft.title}</Typography>
      <Typography>{draft.projectKey} · {formatRuDateTime(draft.createdAt)}</Typography>
      <Chip label="Черновик" />
      <Stack direction="row" spacing={1}>
        <Button onClick={() => props.navigate(`/qa/new?project=${encodeURIComponent(draft.projectId)}&draft=${encodeURIComponent(draft.draftId)}`)}>Открыть</Button>
        <Button disabled={Boolean(busy)} onClick={() => void confirm(draft)}>Подтвердить</Button>
      </Stack>
    </Stack></CardContent></Card>)}
  </Stack>;
}
