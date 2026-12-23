import { useCallback, useEffect, useRef, useState } from "react";

import {
  Alert,
  Button,
  Card,
  CardContent,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  formatRuDateTime,
  Stack,
  Typography,
} from "@awp/platform-ui";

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
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>();
  const [draftToHide, setDraftToHide] = useState<Draft>();
  const [statuses, setStatuses] = useState<
    Record<string, "ready" | "pending" | "unknown" | "missing" | "stalled" | "ambiguous">
  >({});
  const progress = useRef<Record<string, { since: number; signature: string }>>({});
  const confirming = useRef(false);
  const [revision, setRevision] = useState(0);
  const [statusRevision, setStatusRevision] = useState(0);
  const { apiUrl, accessToken, workspaceId, projects, request, onConfirmed } = props;
  const readStatus = useCallback(
    async (draft: Draft, signal?: AbortSignal) => {
      const response = await (request ?? fetch)(
        `${apiUrl}/api/v1/workspaces/${workspaceId}/projects/${draft.projectId}/intake-drafts/${draft.draftId}/qa-status`,
        {
          headers: request ? {} : { authorization: `Bearer ${accessToken}` },
          signal: signal ?? null,
        },
      );
      if (!response.ok) throw new Error("status");
      return (await response.json()) as {
        state?: string;
        command_id?: string | null;
        command_state?: string | null;
        work_item_id?: string | null;
        command_ambiguous?: boolean;
      };
    },
    [apiUrl, accessToken, workspaceId, request],
  );
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const result: Draft[] = [];
      for (const project of projects) {
        if (!project.permissions?.includes("work-item.read")) {
          continue;
        }
        const response = await (request ?? fetch)(
          `${apiUrl}/api/v1/workspaces/${workspaceId}/projects/${project.projectId}/qa/drafts`,
          {
            headers: request ? {} : { authorization: `Bearer ${accessToken}` },
            signal: controller.signal,
          },
        );
        if (!response.ok) {
          throw new Error("drafts");
        }
        const body = (await response.json()) as {
          items: Omit<Draft, "projectId" | "projectKey">[];
        };
        result.push(
          ...body.items.map((item) => ({
            ...item,
            projectId: project.projectId,
            projectKey: project.projectKey,
          })),
        );
      }
      return result;
    };
    void load()
      .then((items) => {
        if (!controller.signal.aborted) {
          setDrafts(
            items.sort(
              (first, second) => Date.parse(second.createdAt) - Date.parse(first.createdAt),
            ),
          );
          setError("");
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setError("Не удалось загрузить черновики. Обновите страницу.");
        }
      });
    return () => controller.abort();
  }, [apiUrl, accessToken, workspaceId, projects, request, revision]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      for (const draft of drafts) {
        try {
          const status = await readStatus(draft, controller.signal);
          if (controller.signal.aborted) return;
          if (
            status.state === "SUBMITTED" &&
            status.command_state === "CONFIRMED" &&
            status.work_item_id
          ) {
            setDrafts((items) =>
              items.filter(
                (item) => item.draftId !== draft.draftId || item.projectId !== draft.projectId,
              ),
            );
            setRevision((value) => value + 1);
            onConfirmed?.();
            return;
          }
          const previous = progress.current[draft.draftId];
          const signature = JSON.stringify([
            status.state,
            status.command_id,
            status.command_state,
            status.work_item_id,
          ]);
          if (status.command_id || previous || status.command_ambiguous) {
            const tracking =
              previous?.signature === signature
                ? previous
                : {
                    since: previous && !previous.signature ? previous.since : Date.now(),
                    signature,
                  };
            progress.current[draft.draftId] = tracking;
            const timedOut = Date.now() - tracking.since >= 90_000;
            setStatuses((current) => ({
              ...current,
              [draft.draftId]: status.command_ambiguous
                ? "ambiguous"
                : timedOut
                  ? status.command_id
                    ? "stalled"
                    : "missing"
                  : "pending",
            }));
          } else {
            setStatuses((current) => ({ ...current, [draft.draftId]: "ready" }));
          }
        } catch {
          if (!controller.signal.aborted) {
            const tracking = progress.current[draft.draftId];
            setStatuses((current) => ({
              ...current,
              [draft.draftId]: tracking
                ? Date.now() - tracking.since >= 90_000
                  ? "stalled"
                  : "pending"
                : "unknown",
            }));
          }
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void check(), 3000);
    };
    if (drafts.length) void check();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [drafts, readStatus, onConfirmed, statusRevision]);
  const confirm = useCallback(
    async (draft: Draft) => {
      if (confirming.current) {
        return;
      }
      confirming.current = true;
      setBusy(draft.draftId);
      setError("");
      try {
        const response = await (request ?? fetch)(
          `${apiUrl}/api/v1/workspaces/${workspaceId}/projects/${draft.projectId}/intake-drafts/${draft.draftId}/qa-confirmation`,
          {
            method: "POST",
            headers: {
              ...(request ? {} : { authorization: `Bearer ${accessToken}` }),
              "content-type": "application/json",
              "idempotency-key": `qa-ui:${draft.draftId}`,
            },
            body: "{}",
          },
        );
        if (!response.ok) {
          const body = (await response.json().catch(() => ({}))) as { code?: string };
          if (body.code === "QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED") {
            throw new Error("jira");
          }
          throw new Error("confirm");
        }
        if (response.status === 202) {
          progress.current[draft.draftId] = { since: Date.now(), signature: "" };
          setStatuses((current) => ({ ...current, [draft.draftId]: "pending" }));
        } else {
          setRevision((value) => value + 1);
          onConfirmed?.();
        }
      } catch (cause) {
        if (cause instanceof Error && cause.message === "jira")
          setError(
            "Jira не подключена. Запрос сохранён как черновик, он в разделе «Запросы» → «Мои черновики»",
          );
        else {
          progress.current[draft.draftId] = { since: Date.now(), signature: "" };
          setStatuses((current) => ({ ...current, [draft.draftId]: "pending" }));
          setError(
            "Результат подтверждения неизвестен. Проверяем состояние этого запроса; повторное создание не требуется.",
          );
        }
      } finally {
        confirming.current = false;
        setBusy(undefined);
      }
    },
    [accessToken, apiUrl, onConfirmed, request, workspaceId],
  );
  const hideDraft = async () => {
    if (!draftToHide || busy) return;
    const draft = draftToHide;
    setBusy(draft.draftId);
    setError("");
    try {
      const response = await (request ?? fetch)(
        `${apiUrl}/api/v1/workspaces/${workspaceId}/projects/${draft.projectId}/qa/drafts/${draft.draftId}/hide`,
        {
          method: "POST",
          headers: request ? {} : { authorization: `Bearer ${accessToken}` },
        },
      );
      if (!response.ok) throw new Error("hide");
      setDrafts((items) =>
        items.filter(
          (item) => item.draftId !== draft.draftId || item.projectId !== draft.projectId,
        ),
      );
      setDraftToHide(undefined);
    } catch {
      setError("Не удалось скрыть черновик. Попробуйте ещё раз.");
    } finally {
      setBusy(undefined);
    }
  };
  if (!drafts.length && !error && !draftToHide) {
    return null;
  }
  return (
    <Stack spacing={2} aria-label="Мои черновики">
      {drafts.length > 0 && (
        <Typography variant="h5" component="h2">
          Мои черновики
        </Typography>
      )}
      {error && <Alert severity="error">{error}</Alert>}
      <Dialog open={Boolean(draftToHide)} onClose={() => !busy && setDraftToHide(undefined)}>
        <DialogTitle>Скрыть черновик?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Черновик исчезнет из списка. Это не отменит уже запущенную обработку и не изменит задачу
            в Jira.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button disabled={Boolean(busy)} onClick={() => setDraftToHide(undefined)}>
            Отмена
          </Button>
          <Button disabled={Boolean(busy)} onClick={() => void hideDraft()}>
            Скрыть
          </Button>
        </DialogActions>
      </Dialog>
      {(showAll ? drafts : drafts.slice(0, 5)).map((draft) => (
        <Card key={`${draft.projectId}:${draft.draftId}`}>
          <CardContent>
            <Stack spacing={1}>
              <Button
                aria-label={`Скрыть черновик ${draft.title}`}
                disabled={Boolean(busy)}
                onClick={() => setDraftToHide(draft)}
                sx={{ alignSelf: "flex-end", minWidth: 0, fontSize: "2.625rem", lineHeight: 1 }}
              >
                ×
              </Button>
              <Typography variant="h6">{draft.title}</Typography>
              <Typography>
                {draft.projectKey} · {formatRuDateTime(draft.createdAt)}
              </Typography>
              <Chip
                label={statuses[draft.draftId] === "pending" ? "Ожидает подтверждения" : "Черновик"}
              />
              {statuses[draft.draftId] === "unknown" && (
                <Typography>
                  Не удалось проверить состояние. Проверка повторится автоматически.
                </Typography>
              )}
              {statuses[draft.draftId] === "missing" && (
                <Typography>
                  Команда не найдена больше 90 секунд. Проверьте статус или обратитесь к
                  администратору; повторное создание не требуется.
                </Typography>
              )}
              {statuses[draft.draftId] === "stalled" && (
                <Typography>
                  Состояние не меняется или недоступно больше 90 секунд. Проверьте статус или
                  обратитесь к администратору; повторное создание не требуется.
                </Typography>
              )}
              {statuses[draft.draftId] === "ambiguous" && (
                <Typography>
                  Найдено несколько команд для черновика. Обратитесь к администратору; повторное
                  создание не требуется.
                </Typography>
              )}
              <Stack direction="row" spacing={1}>
                <Button
                  onClick={() =>
                    props.navigate(
                      `/qa/new?project=${encodeURIComponent(draft.projectId)}&draft=${encodeURIComponent(draft.draftId)}`,
                    )
                  }
                >
                  Открыть
                </Button>
                {["missing", "stalled", "ambiguous"].includes(statuses[draft.draftId] ?? "") ? (
                  <Button onClick={() => setStatusRevision((value) => value + 1)}>
                    Проверить статус
                  </Button>
                ) : (
                  <Button
                    disabled={Boolean(busy) || statuses[draft.draftId] !== "ready"}
                    onClick={() => void confirm(draft)}
                  >
                    Подтвердить
                  </Button>
                )}
              </Stack>
            </Stack>
          </CardContent>
        </Card>
      ))}
      {drafts.length > 5 && (
        <Button aria-expanded={showAll} onClick={() => setShowAll((value) => !value)}>
          {showAll ? "Свернуть черновики" : "Показать все черновики"}
        </Button>
      )}
    </Stack>
  );
}
