import { createRequire } from "node:module";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { QaWorkItemDetail } from "../../../packages/competency-qa/src/ui/contribution.tsx";
import { DevGitLabSection } from "../../../packages/competency-qa/src/ui/dev-gitlab.tsx";

const requireWeb = createRequire(new URL("../../../apps/web/package.json", import.meta.url));
const { JSDOM } = requireWeb("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://example.test/",
});
vi.stubGlobal("window", dom.window);
vi.stubGlobal("document", dom.window.document);
vi.stubGlobal("navigator", dom.window.navigator);
vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
const { createElement } = requireWeb("react") as {
  createElement: (component: unknown, props: object) => unknown;
};
const { render, cleanup, fireEvent, waitFor } = requireWeb("@testing-library/react") as {
  render: (element: unknown) => {
    container: HTMLElement;
    getByText: (text: string) => HTMLElement;
    getByLabelText: (text: string) => HTMLElement;
  };
  cleanup: () => void;
  fireEvent: {
    click: (element: HTMLElement) => void;
    change: (element: HTMLElement, event: object) => void;
  };
  waitFor: (assertion: () => void) => Promise<void>;
};
afterEach(cleanup);
afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

describe("dev GitLab section", () => {
  it.each([true, false])(
    "shows the section only with the server capability header: %s",
    async (enabled) => {
      const request = vi.fn(async (path: string) =>
        path.endsWith("/qa/backlog")
          ? Response.json({
              items: [
                {
                  requestExtension: { workItemId: "item" },
                  currentRequestInputRevision: { title: "Запрос" },
                },
              ],
            })
          : Response.json(
              {
                workItemId: "item",
                operationalReadiness: {},
                sessions: [],
                findings: [],
                verdicts: [],
                readinessAssessments: [],
                evidenceManifestHistories: [],
              },
              { headers: enabled ? { "X-AWP-Dev-GitLab": "enabled" } : {} },
            ),
      );
      const view = render(
        createElement(QaWorkItemDetail, {
          apiUrl: "",
          accessToken: "",
          workspaceId: "w",
          projectId: "p",
          workItemId: "item",
          request,
        }),
      );
      await waitFor(() => expect(view.getByText("Что дальше")).toBeTruthy());
      expect(view.container.textContent?.includes("Ключ задачи разработки или ссылка на MR")).toBe(
        enabled,
      );
    },
  );

  it("searches without persistence and renders all safe results and incomplete notices", async () => {
    const request = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(async () =>
      Response.json({
        incomplete: true,
        matches: [1, 2].map((iid) => ({
          iid: String(iid),
          title: `MR ${iid}`,
          sourceBranch: "feature",
          state: "opened",
          url: `https://git.sberdevices.ru/rndbtoc/team-workflow-platform/-/merge_requests/${iid}`,
          author: { name: "Автор", username: "author" },
          latestCommitAuthor: { name: "Коммитер", username: null },
          pipeline: { status: "success" },
          commits: [{ sha: "a".repeat(40), message: "Изменение" }],
          commitsIncomplete: true,
          pipelinesIncomplete: true,
        })),
      }),
    );
    const view = render(
      createElement(DevGitLabSection, {
        apiUrl: "",
        accessToken: "",
        workspaceId: "w",
        projectId: "p",
        workItemId: "item",
        request,
      }),
    );
    fireEvent.change(view.getByLabelText("Ключ задачи разработки или ссылка на MR"), {
      target: { value: "RNDB2C-100" },
    });
    fireEvent.click(view.getByText("Найти MR"));
    await waitFor(() => expect(view.getByText("MR 2")).toBeTruthy());
    expect(view.getByText("Поиск неполный: показаны не более 60 MR.")).toBeTruthy();
    expect(view.container.textContent).toContain("Автор MR: Автор (@author)");
    expect(view.container.textContent).toContain("Коммитер (логин недоступен)");
    expect(view.container.textContent).toContain("a".repeat(40));
    expect(view.container.textContent).toContain("Список коммитов неполный.");
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[0]).toBe(
      "/api/v1/workspaces/w/projects/p/work-items/item/qa/gitlab-search",
    );
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ query: "RNDB2C-100" }),
    });
  });

  it("does not display provider error details", async () => {
    const request = vi.fn(async () => {
      throw new Error("secret@example.com");
    });
    const view = render(
      createElement(DevGitLabSection, {
        apiUrl: "",
        accessToken: "",
        workspaceId: "w",
        projectId: "p",
        workItemId: "item",
        request,
      }),
    );
    fireEvent.change(view.getByLabelText("Ключ задачи разработки или ссылка на MR"), {
      target: { value: "RNDB2C-100" },
    });
    fireEvent.click(view.getByText("Найти MR"));
    await waitFor(() =>
      expect(
        view.getByText(
          "Не удалось найти данные GitLab. Проверьте ключ или ссылку и повторите поиск.",
        ),
      ).toBeTruthy(),
    );
    expect(view.container.textContent).not.toContain("secret@example.com");
  });
});
