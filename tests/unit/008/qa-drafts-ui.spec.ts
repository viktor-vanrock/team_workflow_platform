import { createRequire } from "node:module";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { OwnQaDrafts } from "../../../apps/web/src/workspace/own-qa-drafts.tsx";
import { QaRequesterIntake } from "../../../packages/competency-qa/src/ui/intake.tsx";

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
vi.stubGlobal("ShadowRoot", dom.window.ShadowRoot);
vi.stubGlobal("DocumentFragment", dom.window.DocumentFragment);
vi.stubGlobal("sessionStorage", dom.window.sessionStorage);
vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
  setTimeout(() => callback(performance.now()), 0),
);
vi.stubGlobal("cancelAnimationFrame", (handle: ReturnType<typeof setTimeout>) =>
  clearTimeout(handle),
);
const { createElement } = requireWeb("react") as {
  createElement: (component: unknown, props: object) => unknown;
};
const { render, cleanup, fireEvent, waitFor } = requireWeb("@testing-library/react") as {
  render: (element: unknown) => {
    container: HTMLElement;
    getByText: (text: string) => HTMLElement;
    queryByText: (text: string) => HTMLElement | null;
  };
  cleanup: () => void;
  fireEvent: { click: (element: HTMLElement) => void };
  waitFor: (assertion: () => void, options?: { timeout?: number }) => Promise<void>;
};
afterEach(() => {
  cleanup();
  dom.window.sessionStorage.clear();
});
afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});
const context = { apiUrl: "", accessToken: "token", workspaceId: "w", projectId: "p" };
const project = { projectId: "p", projectKey: "QA", permissions: ["work-item.read"] };
const draft = { draftId: "draft-id", title: "Мой запрос", createdAt: "2026-01-01T00:00:00Z" };

describe("QA drafts UI", () => {
  it("hides a draft only after confirmation without confirming it", async () => {
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/hide") && init?.method === "POST") return Response.json({ hidden: true });
      if (path.endsWith("qa-status")) return Response.json({ state: "DRAFT", command_id: null });
      return Response.json({ items: [draft] });
    });
    const view = render(
      createElement(OwnQaDrafts, { ...context, projects: [project], request, navigate: vi.fn() }),
    );
    await waitFor(() => expect(view.getByText("Мой запрос")).toBeTruthy());
    fireEvent.click(
      view.container.querySelector('[aria-label="Удалить черновик Мой запрос"]') as HTMLElement,
    );
    expect(view.getByText("Удалить черновик?")).toBeTruthy();
    expect(view.getByText("Черновик исчезнет из списка.")).toBeTruthy();
    expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    fireEvent.click(view.getByText("Отмена"));
    expect(view.getByText("Мой запрос")).toBeTruthy();
    expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    fireEvent.click(
      view.container.querySelector('[aria-label="Удалить черновик Мой запрос"]') as HTMLElement,
    );
    fireEvent.click(view.getByText("Ок"));
    await waitFor(() => expect(view.queryByText("Мой запрос")).toBeNull());
    expect(request.mock.calls.filter(([, init]) => init?.method === "POST")[0]?.[0]).toContain(
      "/qa/drafts/draft-id/hide",
    );
  });
  it("shows the five newest drafts across projects and expands or collapses the rest", async () => {
    const otherProject = { ...project, projectId: "other", projectKey: "OTHER" };
    const items = Array.from({ length: 7 }, (_value, index) => ({
      draftId: `draft-${index}`,
      title: `Черновик ${index}`,
      createdAt: `2026-01-0${index + 1}T00:00:00Z`,
    }));
    const request = vi.fn(async (path: string) =>
      path.endsWith("qa-status")
        ? Response.json({ state: "DRAFT", command_id: null })
        : Response.json({
            items: path.includes("/projects/other/") ? items.slice(4) : items.slice(0, 4),
          }),
    );
    const view = render(
      createElement(OwnQaDrafts, {
        ...context,
        projects: [project, otherProject],
        request,
        navigate: vi.fn(),
      }),
    );
    await waitFor(() => expect(view.getByText("Черновик 6")).toBeTruthy());
    expect(view.queryByText("Черновик 0")).toBeNull();
    expect(view.queryByText("Черновик 1")).toBeNull();
    const titles = () =>
      Array.from(view.container.querySelectorAll("h6")).map((element) => element.textContent);
    expect(titles()).toEqual([
      "Черновик 6",
      "Черновик 5",
      "Черновик 4",
      "Черновик 3",
      "Черновик 2",
    ]);
    fireEvent.click(view.getByText("Показать все черновики"));
    expect(titles()).toEqual([
      "Черновик 6",
      "Черновик 5",
      "Черновик 4",
      "Черновик 3",
      "Черновик 2",
      "Черновик 1",
      "Черновик 0",
    ]);
    fireEvent.click(view.getByText("Свернуть черновики"));
    expect(titles()).toHaveLength(5);
  });
  it("shows own drafts and confirms the same idempotency key on retry", async () => {
    const request = vi.fn(async (_path: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Response.json({ code: "QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED" }, { status: 409 })
        : _path.endsWith("qa-status")
          ? Response.json({ state: "DRAFT", command_id: null })
          : Response.json({ items: [draft] }),
    );
    const navigate = vi.fn();
    const view = render(
      createElement(OwnQaDrafts, { ...context, projects: [project], request, navigate }),
    );
    await waitFor(() => expect(view.getByText("Мои черновики")).toBeTruthy());
    expect(view.getByText("Мой запрос")).toBeTruthy();
    expect(view.getByText("Черновик")).toBeTruthy();
    await waitFor(() =>
      expect((view.getByText("Подтвердить") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(view.getByText("Открыть"));
    expect(navigate).toHaveBeenCalledWith("/qa/new?project=p&draft=draft-id");
    for (let count = 1; count <= 2; count++) {
      fireEvent.click(view.getByText("Подтвердить"));
      await waitFor(() =>
        expect(request.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(count),
      );
      await waitFor(() =>
        expect(
          view.getByText(
            "Jira не подключена. Запрос сохранён как черновик, он в разделе «Запросы» → «Мои черновики»",
          ),
        ).toBeTruthy(),
      );
    }
    for (const [, init] of request.mock.calls.filter((call) => call[1]?.method === "POST")) {
      expect(new Headers(init?.headers).get("idempotency-key")).toBe("qa-ui:draft-id");
    }
  });
  it("waits for a 202 command and refreshes both lists only after confirmation", async () => {
    let confirmed = false;
    const onConfirmed = vi.fn();
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") return Response.json({}, { status: 202 });
      if (path.endsWith("qa-status"))
        return Response.json(
          confirmed
            ? {
                state: "SUBMITTED",
                command_id: "command",
                command_state: "CONFIRMED",
                work_item_id: "work",
              }
            : { state: "DRAFT", command_id: null },
        );
      return Response.json({ items: confirmed ? [] : [draft] });
    });
    const view = render(
      createElement(OwnQaDrafts, {
        ...context,
        projects: [project],
        request,
        navigate: vi.fn(),
        onConfirmed,
      }),
    );
    await waitFor(() =>
      expect((view.getByText("Подтвердить") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(view.getByText("Подтвердить"));
    await waitFor(() => expect(view.getByText("Ожидает подтверждения")).toBeTruthy());
    expect(onConfirmed).not.toHaveBeenCalled();
    expect((view.getByText("Подтвердить") as HTMLButtonElement).disabled).toBe(true);
    confirmed = true;
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(request.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });
  it("resumes checking an existing command instead of submitting again", async () => {
    const request = vi.fn(async (path: string) =>
      path.endsWith("qa-status")
        ? Response.json({ state: "DRAFT", command_id: "command", command_state: "DISPATCHED" })
        : Response.json({ items: [draft] }),
    );
    const view = render(
      createElement(OwnQaDrafts, { ...context, projects: [project], request, navigate: vi.fn() }),
    );
    await waitFor(() => expect(view.getByText("Ожидает подтверждения")).toBeTruthy());
    expect((view.getByText("Подтвердить") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(view.getByText("Подтвердить"));
    expect(request.mock.calls.every(([path]) => !path.endsWith("qa-confirmation"))).toBe(true);
  });
  it("does not render the block when the list is empty", async () => {
    const request = vi.fn(async () => Response.json({ items: [] }));
    const view = render(
      createElement(OwnQaDrafts, { ...context, projects: [project], request, navigate: vi.fn() }),
    );
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    expect(view.queryByText("Мои черновики")).toBeNull();
  });
  it("starts a new request with empty fields instead of restoring a previous draft", () => {
    sessionStorage.setItem(
      "draft",
      JSON.stringify({ draft: { draftId: "old" }, snapshot: { title: "Старый запрос" } }),
    );
    const view = render(
      createElement(QaRequesterIntake, { context: { ...context, draftStorageKey: "draft" } }),
    );
    expect(view.getByText("Создание QA-запроса")).toBeTruthy();
    expect(view.queryByText("Старый запрос")).toBeNull();
    const title = view.container.querySelector(
      'input[placeholder="Например: проверить оплату банковской картой"]',
    ) as HTMLInputElement;
    expect(title.value).toBe("");
  });
  it("loads server content instead of session storage and confirms the same draft", async () => {
    sessionStorage.setItem(
      "draft",
      JSON.stringify({ draft: { draftId: "old" }, snapshot: { title: "Старый" } }),
    );
    const request = vi.fn(async (_path: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Response.json({ code: "QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED" }, { status: 409 })
        : Response.json({
            ...draft,
            state: "DRAFT",
            resourceVersion: 1,
            content: { title: "С сервера", requestKind: "smoke", goal: "Цель проверки" },
          }),
    );
    const view = render(
      createElement(QaRequesterIntake, {
        context: { ...context, request, draftStorageKey: "draft" },
        draftId: "draft-id",
      }),
    );
    await waitFor(() => expect(view.getByText("С сервера")).toBeTruthy());
    expect(view.getByText("Цель проверки")).toBeTruthy();
    expect(view.queryByText("Старый")).toBeNull();
    fireEvent.click(view.getByText("Отправить запрос"));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(new Headers(request.mock.calls[1]![1]?.headers).get("idempotency-key")).toBe(
      "qa-ui:draft-id",
    );
  });
  it("reports unavailable or foreign drafts without showing a stale saved draft", async () => {
    const request = vi.fn(async () => new Response(null, { status: 404 }));
    const view = render(
      createElement(QaRequesterIntake, { context: { ...context, request }, draftId: "missing" }),
    );
    await waitFor(() =>
      expect(
        view.getByText(
          "Черновик не найден или недоступен. Вернитесь в раздел «Запросы» → «Мои черновики».",
        ),
      ).toBeTruthy(),
    );
    expect(view.queryByText("Отправить запрос")).toBeNull();
  });
});
