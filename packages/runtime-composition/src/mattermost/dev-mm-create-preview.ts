export function renderDevMmCreatePreview(draft: unknown): string {
  if (!draft || typeof draft !== "object" || Array.isArray(draft))
    throw new Error("DEV_MM_CREATE_PREVIEW_INVALID");
  let value: string;
  try {
    value = JSON.stringify(draft, null, 2).replaceAll("`", "\\u0060");
  } catch {
    throw new Error("DEV_MM_CREATE_PREVIEW_INVALID");
  }
  const record = draft as Record<string, unknown>;
  const fields = record.fields && typeof record.fields === "object" && !Array.isArray(record.fields)
    ? record.fields as Record<string, unknown> : null;
  const field = (entry: unknown) => JSON.stringify(entry).replaceAll("`", "\\u0060");
  const readable = fields && typeof record.projectKey === "string" && typeof fields.summary === "string" &&
    typeof fields.description === "string" && Array.isArray(fields.labels) && (record.priorityName === null || typeof record.priorityName === "string") &&
    (record.assigneeName === null || typeof record.assigneeName === "string")
    ? `Проект: ${field(record.projectKey)}\nНазвание: ${field(fields.summary)}\nОписание: ${field(fields.description)}\n` +
      `${record.priorityName === null ? "" : `Приоритет: ${field(record.priorityName)}\n`}Исполнитель: ${field(record.assigneeName ?? "Без исполнителя")}\n` +
      `Метки: ${field(fields.labels)}\n\nПолные данные:\n${value}`
    : value;
  const missingAssignee = record.assigneeState === "NOT_FOUND"
    ? "Указанный исполнитель не найден в базе AWP. Задача будет создана без исполнителя.\n"
    : "";
  const preview = `Проверьте данные задачи перед созданием:\n${missingAssignee}\`\`\`\n${readable}\n\`\`\`\nПодтвердите создание или напишите, что изменить.`;
  if (preview.length > 4000 || Buffer.byteLength(JSON.stringify(preview), "utf8") > 7000)
    throw new Error("DEV_MM_CREATE_PREVIEW_INVALID");
  return preview;
}
