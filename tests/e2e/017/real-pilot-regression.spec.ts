import { expect, test } from "@playwright/test";

test.skip(process.env.AWP_REAL_PILOT_TESTS !== "true", "Requires the running local pilot");

const expected = {
  "requester.alpha": [
    "Обзор",
    "Создать проект с Hermes",
    "Новый запрос",
    "Запросы",
    "Очередь",
    "Проекты",
    "Как работать",
  ],
  "executor.alpha": ["Обзор", "Запросы", "Очередь", "Проекты", "Как работать"],
};
for (const [persona, baseline] of Object.entries(expected)) {
  test(`${persona} uses real pilot API and original navigation`, async ({ page }) => {
    const calls: { url: string; status: number; authorization: string }[] = [];
    page.on("response", (response) => {
      const url = response.url();
      if (url.includes("/local/workspaces/") || url.includes("/qa/queue"))
        calls.push({
          url,
          status: response.status(),
          authorization: response.request().headers().authorization ?? "",
        });
    });
    await page.goto("http://localhost:55173/");
    await page.getByLabel("Участник и роль").selectOption(persona);
    const exchange = page.waitForResponse(
      (response) =>
        response.url().includes("/local/persona/exchange") &&
        response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Начать работу", exact: true }).click();
    const identity = (await (await exchange).json()) as { platformPermissions?: string[] };
    const nav = page.getByRole("navigation", { name: "Основная навигация" });
    await expect(nav).toBeVisible();
    const labels = await nav
      .locator(":scope > .MuiStack-root")
      .last()
      .getByRole("link")
      .allTextContents();
    expect(labels.map((value) => value.trim())).toEqual([
      ...baseline,
      ...(identity.platformPermissions?.includes("platform.users.read")
        ? ["Пользователи и доступы"]
        : []),
    ]);
    await nav.getByRole("link", { name: "Запросы", exact: true }).click();
    await expect(page.getByText("Не удалось загрузить доступные задачи.")).toHaveCount(0);
    await expect
      .poll(() =>
        calls.some(
          (call) =>
            call.url.includes("/subjects") &&
            call.status === 200 &&
            call.authorization.startsWith("Bearer "),
        ),
      )
      .toBe(true);
    await nav.getByRole("link", { name: "Очередь", exact: true }).click();
    await expect
      .poll(() =>
        calls.some(
          (call) =>
            call.url.includes("/qa/queue") &&
            call.status === 200 &&
            call.authorization.startsWith("Bearer "),
        ),
      )
      .toBe(true);
    expect(calls.every((call) => !call.url.includes("/qa-api/"))).toBe(true);
    await expect(page.getByText("Не удалось загрузить очередь.", { exact: false })).toHaveCount(0);
  });
}
