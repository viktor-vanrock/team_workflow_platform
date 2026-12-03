import type { AddressInfo } from "node:net";
import { resolve } from "node:path";

import { expect, test } from "@playwright/test";

import {
  createServer,
  type ViteDevServer,
} from "../../../apps/web/node_modules/vite/dist/node/index.js";

let server: ViteDevServer;
let origin: string;
test.beforeAll(async () => {
  server = await createServer({
    configFile: resolve("apps/web/vite.config.ts"),
    define: {
      "import.meta.env.VITE_AWP_AUTH_MODE": JSON.stringify("corporate"),
      "import.meta.env.VITE_AWP_API_URL": JSON.stringify(""),
      "import.meta.env.VITE_AWP_COMPOSITION": JSON.stringify("qa-jira-gitlab-mattermost-test"),
    },
    server: { host: "127.0.0.1", port: 0 },
    logLevel: "error",
  });
  await server.listen();
  origin = `http://127.0.0.1:${(server.httpServer!.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  await server.close();
});

test("QA menu, direct links, refresh, OIDC returns and expired sessions", async ({ page }) => {
  test.setTimeout(90_000);
  let signedIn = false;
  let rights = true;
  let expired = false;
  let logins = 0;
  await page.route("**/api/v1/auth/session", (route) =>
    signedIn
      ? route.fulfill({
          json: {
            principalId: "user",
            subject: "user",
            csrfToken: "a".repeat(43),
            expiresAt: new Date(Date.now() + 300000).toISOString(),
          },
        })
      : route.fulfill({ status: 401, json: {} }),
  );
  await page.route("**/api/v1/auth/login", (route) => {
    logins++;
    const body = route.request().postDataJSON() as { returnPath: string };
    expect(body.returnPath).toBe("/access");
    signedIn = true;
    return route.fulfill({ json: { authorizationUrl: `${origin}/access` } });
  });
  await page.route("**/api/v1/access/me", (route) =>
    route.fulfill({
      json: {
        status: "ACTIVE",
        platformPermissions: [],
        memberships: [
          { workspaceId: "w", workspaceName: "QA", roleKeys: ["requester"], state: "ACTIVE" },
        ],
      },
    }),
  );
  await page.route("**/api/v1/workspaces/w/project-dialogues", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: "d",
            version: 1,
            state: "READY",
            draft: { name: "Проект", key: "QA" },
            messages: [],
          },
        ],
      },
    }),
  );
  await page.route("**/api/v1/workspaces/w/projects{,/**,?*}", (route) => {
    if (expired) return route.fulfill({ status: 401 });
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("qa-permissions"))
      return route.fulfill({
        json: {
          projectId: "p",
          permissions: rights
            ? ["qa.request.create", "work-item.read", "queue.portfolio.read"]
            : [],
        },
      });
    return route.fulfill({ json: { items: [{ id: "p", key: "PROJ" }] } });
  });
  for (const [path, label] of [
    ["/qa/new?project=p", "Новый запрос"],
    ["/qa/requests", "Запросы"],
    ["/qa/queue", "Очередь"],
    ["/projects/hermes", "Новый проект с Hermes"],
  ] as const) {
    signedIn = false;
    await page.goto(`${origin}${path}`);
    await page.getByRole("button", { name: "Войти через Keycloak" }).click();
    await expect(page).toHaveURL(`${origin}${path}`);
    if (path.startsWith("/qa/"))
      await expect(page.getByRole("heading", { name: label, exact: true })).toBeVisible();
    else await expect(page.getByRole("heading", { name: label })).toBeVisible();
    await page.reload();
    await expect(page).toHaveURL(`${origin}${path}`);
    await page.getByRole("button", { name: "Подтвердить вход" }).click();
    await expect(page).toHaveURL(`${origin}${path}`);
  }
  rights = false;
  await page.goto(`${origin}/qa/new`);
  await expect(
    page.getByText("Нет доступа к этому разделу. Обратитесь к администратору."),
  ).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Основная навигация" }).getByText("Новый запрос"),
  ).toHaveCount(0);
  rights = true;
  expired = true;
  await page.goto(`${origin}/qa/queue`);
  await expect(page.getByRole("button", { name: "Войти через Keycloak" })).toBeVisible();
  const before = logins;
  await page.waitForTimeout(300);
  expect(logins).toBe(before);
});

test("corporate menu uses supported routes and fits a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({
      json: {
        principalId: "user",
        subject: "user",
        csrfToken: "a".repeat(43),
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      },
    }),
  );
  await page.route("**/api/v1/access/me", (route) =>
    route.fulfill({
      json: {
        status: "ACTIVE",
        platformPermissions: ["platform.users.read"],
        memberships: [
          { workspaceId: "w", workspaceName: "QA", roleKeys: ["requester"], state: "ACTIVE" },
        ],
      },
    }),
  );
  await page.route("**/api/v1/workspaces/w/projects{,/**,?*}", (route) => {
    if (new URL(route.request().url()).pathname.endsWith("qa-permissions"))
      return route.fulfill({
        json: {
          projectId: "p",
          permissions: [
            "qa.request.create",
            "work-item.read",
            "queue.portfolio.read",
            "qa.automation.read",
          ],
        },
      });
    return route.fulfill({ json: { items: [{ id: "p", key: "PROJ" }] } });
  });
  await page.goto(`${origin}/access`);
  const nav = page.getByRole("navigation", { name: "Основная навигация" });
  await expect(nav.getByRole("link", { name: "Новый запрос" })).toBeVisible();
  for (const label of [
    "Обзор",
    "Запросы",
    "Очередь",
    "Проекты",
    "Создать проект с Hermes",
    "Пользователи и доступы",
  ])
    await expect(nav.getByRole("link", { name: label, exact: true })).toBeVisible();
  for (const label of [
    "Автоматические проверки",
    "Доставка уведомлений",
    "Настройки проекта",
    "Инструменты разработки",
  ])
    await expect(nav.getByText(label)).toHaveCount(0);
  const bounds = await page.evaluate(() => {
    const menu = document
      .querySelector('nav[aria-label="Основная навигация"]')!
      .getBoundingClientRect();
    const main = document.querySelector("main")!.getBoundingClientRect();
    return {
      menuBottom: menu.bottom,
      mainTop: main.top,
      width: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    };
  });
  expect(bounds.menuBottom).toBeLessThanOrEqual(bounds.mainTop + 1);
  expect(bounds.width).toBeLessThanOrEqual(bounds.viewport);
  await nav.getByRole("link", { name: "Новый запрос" }).click();
  await expect(page.getByText("Выберите проект нового запроса.")).toBeVisible();
  await expect(page.getByRole("link", { name: "PROJ" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("link", { name: "PROJ" })).toBeVisible();
});

test("missing Jira keeps the same draft across retries and refresh", async ({ page }) => {
  let drafts = 0;
  const keys: string[] = [];
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({
      json: {
        principalId: "user",
        subject: "user",
        csrfToken: "a".repeat(43),
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      },
    }),
  );
  await page.route("**/api/v1/access/me", (route) =>
    route.fulfill({
      json: {
        status: "ACTIVE",
        platformPermissions: [],
        memberships: [
          { workspaceId: "w", workspaceName: "QA", roleKeys: ["requester"], state: "ACTIVE" },
        ],
      },
    }),
  );
  await page.route("**/api/v1/workspaces/w/projects{,/**,?*}", (route) => {
    if (new URL(route.request().url()).pathname.endsWith("qa-permissions"))
      return route.fulfill({
        json: { projectId: "p", permissions: ["qa.request.create", "qa.request.confirm"] },
      });
    return route.fulfill({ json: { items: [{ id: "p", key: "PROJ" }] } });
  });
  await page.route("**/qa-api/api/v1/workspaces/w/projects/p/**", (route) => {
    expect(route.request().headers().authorization).toBeUndefined();
    expect(route.request().headers()["x-csrf-token"]).toBe("a".repeat(43));
    if (route.request().url().endsWith("/qa/intake")) {
      drafts++;
      return route.fulfill({ json: { draftId: "draft-1", state: "DRAFT", resourceVersion: 1 } });
    }
    keys.push(route.request().headers()["idempotency-key"] ?? "");
    return route.fulfill({ status: 409, json: { code: "QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED" } });
  });
  await page.goto(`${origin}/qa/new?project=p`);
  await page.getByLabel("Название", { exact: true }).fill("Проверить сценарий");
  await page.getByRole("button", { name: "Проверить запрос" }).click();
  await page.getByRole("button", { name: "Отправить запрос" }).click();
  await expect(page.getByText("Jira не подключена, запрос сохранён как черновик")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Отправить запрос" }).click();
  await expect(page.getByText("Jira не подключена, запрос сохранён как черновик")).toBeVisible();
  expect(drafts).toBe(1);
  expect(keys).toEqual(["qa-ui:draft-1", "qa-ui:draft-1"]);
});
