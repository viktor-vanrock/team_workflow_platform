import { useEffect, useState } from "react";

export interface WorkspaceSubject {
  readonly id: string;
  readonly kind: "WORK_ITEM" | "DRAFT" | "CANDIDATE";
  readonly projectId: string;
  readonly projectKey: string;
  readonly title: string;
  readonly status: string;
}
export function useWorkspaceSubjects(context: {
  apiUrl: string;
  accessToken: string;
  workspaceId: string;
  projects?: readonly { projectId: string; projectKey: string; permissions?: readonly string[] }[];
  request?: (path: string, init?: RequestInit) => Promise<Response>;
  mode?: "local" | "corporate";
}) {
  const [revision, setRevision] = useState(0);
  const reload = () => setRevision((value) => value + 1);
  const [items, setItems] = useState<readonly WorkspaceSubject[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const { apiUrl, accessToken, workspaceId } = context;
  const request = context.mode === "local" ? undefined : context.request;
  const projects = request ? context.projects : undefined;
  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) {
        setLoading(true);
        setItems([]);
        setError("");
      }
    });
    const load = async (): Promise<{ items: WorkspaceSubject[] }> => {
      if (request) {
        const items: WorkspaceSubject[] = [];
        for (const project of projects ?? []) {
          if (!project.permissions?.includes("work-item.read")) continue;
          const response = await request(
            `${apiUrl}/api/v1/workspaces/${workspaceId}/projects/${project.projectId}/qa/backlog`,
            { signal: controller.signal },
          );
          if (!response.ok) throw new Error("Не удалось загрузить доступные задачи.");
          const body = (await response.json()) as {
            items: {
              requestExtension: { workItemId: string };
              currentRequestInputRevision: { title: string };
            }[];
          };
          for (const item of body.items)
            items.push({
              id: item.requestExtension.workItemId,
              kind: "WORK_ITEM",
              projectId: project.projectId,
              projectKey: project.projectKey,
              title: item.currentRequestInputRevision.title,
              status: "",
            });
        }
        return { items };
      }
      const response = await fetch(`${apiUrl}/local/workspaces/${workspaceId}/subjects`, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: controller.signal,
      });
      if (!response.ok)
        throw new Error(
          response.status === 403
            ? "Нет доступа к запросам."
            : "Не удалось загрузить доступные задачи.",
        );
      return (await response.json()) as { items: WorkspaceSubject[] };
    };
    void load()
      .then((body) => {
        if (!controller.signal.aborted) {
          setItems(body.items);
          setError("");
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(
            cause instanceof Error ? cause.message : "Не удалось загрузить доступные задачи.",
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [apiUrl, accessToken, workspaceId, revision, projects, request]);
  return { items, error, loading, reload };
}
export const requestHref = (projectId: string, id: string) =>
  `/qa/requests?project=${encodeURIComponent(projectId)}&request=${encodeURIComponent(id)}`;
export const subjectLabel = (item: WorkspaceSubject) =>
  `${item.projectKey} · ${item.title} · ${{ WORK_ITEM: "Запрос", DRAFT: "Черновик", CANDIDATE: "Обращение" }[item.kind]}`;
