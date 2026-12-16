import type { OperationalRequestCreateInput } from "@awp/connector-sdk";

function escapeWiki(value: string): string {
  return value.replace(/\r\n?/gu, "\n").replace(/[\\{}[\]|!*_+\-~^?#.()<>]/gu, "\\$&");
}

export function qaJiraRequestDescription(input: OperationalRequestCreateInput): string {
  const sections: readonly (readonly [string, string | undefined])[] = [
    ["Цель проверки", input.description],
    ["Область проверки", input.scope],
    ["Ожидаемый результат", input.acceptanceOutcome],
    ["Влияние на бизнес", input.businessImpact],
    ["Автор", input.author],
  ];
  const output = sections
    .filter(([, value]) => value?.trim())
    .map(([title, value]) => `h3. ${title}\n${escapeWiki(value!)}`);
  if (input.awpRequestUrl?.trim()) {
    let url: URL;
    try {
      url = new URL(input.awpRequestUrl);
    } catch {
      throw new Error("JIRA_AWP_REQUEST_URL_INVALID");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new Error("JIRA_AWP_REQUEST_URL_INVALID");
    const href = url.href.replace(/[[\]|\\]/gu, (character) => encodeURIComponent(character));
    output.push(`h3. Ссылка на запрос в AWP\n[Открыть запрос|${href}]`);
  }
  return [...output, "Создано AWP"].join("\n\n");
}
