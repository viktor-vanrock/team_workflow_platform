import { describe, expect, it } from "vitest";

import { qaCreateInputFromDraft } from "../../packages/competency-qa/src/application/qa-intake.ts";
import { assertSparseRequestCreate } from "../../packages/connector-sdk/src/operational-work-item.ts";
import { qaJiraRequestDescription } from "../../packages/runtime-composition/src/jira/qa-request-description.ts";

describe("Jira QA request description", () => {
  const input = qaCreateInputFromDraft(
    {
      id: "draft /1",
      authoritativeClassificationKey: "INTERNAL",
      payload: {
        schemaVersion: 1,
        title: "Проверка",
        requestKind: "smoke",
        requestedClassificationKey: "INTERNAL",
        goal: "Цель\nh3. подмена\n{code}опасно{code}",
        scope: "Проверка [ссылка|https://example.org]",
        acceptanceOutcome: "Работает",
        businessImpact: "Важно",
      },
    },
    { author: "user.name", browserOrigin: "https://awp.example.org", projectId: "project /1" },
  );

  it("passes the form, trusted author and encoded draft URL into v2", () => {
    expect(input).toMatchObject({
      schemaVersion: 2,
      summary: "Проверка",
      description: "Цель\nh3. подмена\n{code}опасно{code}",
      scope: "Проверка [ссылка|https://example.org]",
      acceptanceOutcome: "Работает",
      businessImpact: "Важно",
      author: "user.name",
      awpRequestUrl: "https://awp.example.org/qa/new?project=project%20%2F1&draft=draft%20%2F1",
    });
  });

  it("uses the configured dev browser origin in the Jira request link", () => {
    const draft = {
      id: "914a1180-bd9d-4904-9b77-91e917967aaa",
      authoritativeClassificationKey: "INTERNAL",
      payload: { schemaVersion: 1 as const, title: "Demo", requestKind: "smoke" as const, requestedClassificationKey: "INTERNAL" },
    };
    const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const origin = "https://workflow-platform.dev.sberdevices.ru";
    const request = qaCreateInputFromDraft(draft, { author: "requester", browserOrigin: origin, projectId });
    expect(request.awpRequestUrl).toBe(`${origin}/qa/new?project=${projectId}&draft=${draft.id}`);
    const description = qaJiraRequestDescription(request);
    expect(description).toContain(`[Открыть запрос|${request.awpRequestUrl}]`);
    expect(description).not.toContain("localhost");
  });

  it("escapes injected wiki syntax and emits the agreed sections", () => {
    const description = qaJiraRequestDescription(input);
    expect(description).toContain(
      "h3. Цель проверки\nЦель\nh3\\. подмена\n\\{code\\}опасно\\{code\\}",
    );
    expect(description).toContain(
      "h3. Область проверки\nПроверка \\[ссылка\\|https://example\\.org\\]",
    );
    expect(description).toContain("h3. Ожидаемый результат\nРаботает");
    expect(description).toContain("h3. Влияние на бизнес\nВажно");
    expect(description).toContain("h3. Автор\nuser\\.name");
    expect(description).toContain(
      "h3. Ссылка на запрос в AWP\n[Открыть запрос|https://awp.example.org/qa/new?project=project%20%2F1&draft=draft%20%2F1]",
    );
    expect(description.endsWith("Создано AWP")).toBe(true);
  });

  it("escapes formatting, links, macros, headings, tables and backslashes in user text", () => {
    const userText = String.raw`*bold* _x_ [link|http://evil] {code} {noformat}
h1. Заголовок
|таблица| ${"\\"}`;
    const expectedText = String.raw`\*bold\* \_x\_ \[link\|http://evil\] \{code\} \{noformat\}
h1\. Заголовок
\|таблица\| \\`;
    const description = qaJiraRequestDescription({
      ...input,
      description: userText,
      scope: userText,
      acceptanceOutcome: "",
      businessImpact: "",
      author: "user",
      awpRequestUrl: "",
    });
    expect(description).toBe(
      `h3. Цель проверки\n${expectedText}\n\nh3. Область проверки\n${expectedText}\n\nh3. Автор\nuser\n\nСоздано AWP`,
    );
  });

  it("omits absent sections and origin", () => {
    const sparse = qaCreateInputFromDraft(
      {
        id: "id",
        authoritativeClassificationKey: "INTERNAL",
        payload: {
          schemaVersion: 1,
          title: "Title",
          requestKind: "smoke",
          requestedClassificationKey: "INTERNAL",
        },
      },
      { author: "user", projectId: "project" },
    );
    expect(sparse).not.toHaveProperty("awpRequestUrl");
    expect(qaJiraRequestDescription(sparse)).toBe("h3. Автор\nuser\n\nСоздано AWP");
    expect(qaJiraRequestDescription({ ...sparse, description: " \n ", scope: "\t" })).toBe(
      "h3. Автор\nuser\n\nСоздано AWP",
    );
  });

  it("rejects unsafe request link URLs", () => {
    expect(() =>
      qaJiraRequestDescription({ ...input, awpRequestUrl: "https://user:secret@example.org/" }),
    ).toThrow("JIRA_AWP_REQUEST_URL_INVALID");
    expect(() =>
      qaJiraRequestDescription({ ...input, awpRequestUrl: "javascript:alert(1)" }),
    ).toThrow("JIRA_AWP_REQUEST_URL_INVALID");
  });

  it("rejects v2 titles above 255 characters but accepts legacy titles", () => {
    const { author, ...withoutAuthor } = input;
    expect(author).toBe("user.name");
    expect(() => assertSparseRequestCreate(withoutAuthor)).toThrow();
    expect(() => assertSparseRequestCreate({ ...input, summary: "a".repeat(256) })).toThrow();
    expect(() => assertSparseRequestCreate({ ...input, summary: "a".repeat(255) })).not.toThrow();
    const { schemaVersion, ...legacy } = input;
    expect(schemaVersion).toBe(2);
    expect(() => assertSparseRequestCreate({ ...legacy, summary: "a".repeat(256) })).not.toThrow();
  });
});
