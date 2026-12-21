export type DevMmClassifiedIntent =
  | { readonly kind: "MINE" }
  | { readonly kind: "STATUS"; readonly key: string }
  | { readonly kind: "ASSIGNEE" }
  | { readonly kind: "UNKNOWN" };

const statusKey =
  /^(?:[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}|[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{12})$/u;

export function parseDevMmClassifiedIntent(value: unknown): DevMmClassifiedIntent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (record.kind === "STATUS") {
    if (
      keys.length !== 2 ||
      !keys.includes("key") ||
      typeof record.key !== "string" ||
      !statusKey.test(record.key)
    )
      return null;
    return { kind: "STATUS", key: record.key };
  }
  if (
    keys.length === 1 &&
    (record.kind === "MINE" || record.kind === "ASSIGNEE" || record.kind === "UNKNOWN")
  )
    return { kind: record.kind };
  return null;
}
