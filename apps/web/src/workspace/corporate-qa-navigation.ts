export const corporateQaRoutes = [
  { path: "/qa/new", label: "Новый запрос", permission: "qa.request.create" },
  { path: "/qa/requests", label: "Запросы", permission: "work-item.read" },
  { path: "/qa/queue", label: "Очередь", permission: "queue.portfolio.read" },
] as const;

const returnPaths = new Set<string>([
  ...corporateQaRoutes.map((route) => route.path),
  "/projects/hermes",
]);
const returnKey = "awp:corporate-qa-return";

export function saveCorporateReturn(
  storage: Storage,
  path: string,
  search: string,
  principalId?: string,
) {
  if (!returnPaths.has(path)) return;
  const query = new URLSearchParams(search);
  const project = query.get("project");
  const request = query.get("request");
  const safe = new URLSearchParams();
  if (project && /^[a-zA-Z0-9_-]{1,128}$/u.test(project)) safe.set("project", project);
  if (request && /^[a-zA-Z0-9_-]{1,128}$/u.test(request)) safe.set("request", request);
  storage.setItem(
    returnKey,
    JSON.stringify({ path, search: safe.toString(), principalId, expiresAt: Date.now() + 600_000 }),
  );
}

export function takeCorporateReturn(storage: Storage, principalId: string): string | undefined {
  const raw = storage.getItem(returnKey);
  storage.removeItem(returnKey);
  if (!raw || raw.length > 1000) return;
  try {
    const value = JSON.parse(raw) as {
      path?: unknown;
      search?: unknown;
      principalId?: unknown;
      expiresAt?: unknown;
    };
    if (
      typeof value.path !== "string" ||
      !returnPaths.has(value.path) ||
      typeof value.search !== "string" ||
      (value.principalId !== undefined && value.principalId !== principalId) ||
      typeof value.expiresAt !== "number" ||
      value.expiresAt <= Date.now() ||
      value.expiresAt > Date.now() + 600_000
    )
      return;
    const params = new URLSearchParams(value.search);
    if (
      [...params.keys()].some((key) => !["project", "request"].includes(key)) ||
      [...params.values()].some((item) => !/^[a-zA-Z0-9_-]{1,128}$/u.test(item))
    )
      return;
    return `${value.path}${value.search ? `?${params}` : ""}`;
  } catch {
    return;
  }
}
