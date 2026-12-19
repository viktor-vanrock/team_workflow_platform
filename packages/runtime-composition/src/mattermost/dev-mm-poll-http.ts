import { devMattermostBotUserId, devMattermostChannelId } from "./dev-mattermost-policy.ts";
import type { DevMmPollAuthorization } from "./dev-mm-poll-authorization.ts";

export class DevMmPollHttpError extends Error {
  constructor(
    readonly code: "RATE_LIMITED" | "HTTP_ERROR" | "RESPONSE_INVALID",
    readonly httpStatus: number,
    readonly retryAfterMs: number = 0,
  ) {
    super("DEV_MM_POLL_HTTP_ERROR");
  }
}

export function devMmPollRetryAfter(value: string | null, now: number): number {
  if (!value) return 15_000;
  const seconds = /^\d{1,6}$/u.test(value.trim()) ? Number(value.trim()) : NaN;
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(1_000, Math.min(300_000, delay)) : 15_000;
}

export class DevMmPollHttp {
  constructor(
    private readonly authorization: DevMmPollAuthorization,
    private readonly get: (path: string) => Promise<Response>,
    private readonly clock: () => number = Date.now,
  ) {}

  private async read(path: string): Promise<unknown> {
    if (!this.authorization.authorizeGet(path)) throw new Error("DEV_MM_POLL_AUTH_DENIED");
    const response = await this.get(path);
    if (!response.ok) {
      const retryAfter =
        response.status === 429
          ? devMmPollRetryAfter(response.headers.get("retry-after"), this.clock())
          : 0;
      await response.body?.cancel();
      throw new DevMmPollHttpError(
        response.status === 429 ? "RATE_LIMITED" : "HTTP_ERROR",
        response.status,
        retryAfter,
      );
    }
    try {
      return (await response.json()) as unknown;
    } catch {
      throw new DevMmPollHttpError("RESPONSE_INVALID", response.status);
    }
  }

  async verifyBot(): Promise<void> {
    const user = await this.read("/api/v4/users/me");
    if (
      !user ||
      typeof user !== "object" ||
      Array.isArray(user) ||
      (user as { id?: unknown }).id !== devMattermostBotUserId
    )
      throw new DevMmPollHttpError("RESPONSE_INVALID", 200);
  }

  async page(page: number, perPage: number): Promise<unknown> {
    if (!Number.isInteger(page) || page < 0 || page > 9 || perPage !== 50)
      throw new Error("DEV_MM_POLL_AUTH_DENIED");
    return await this.read(
      `/api/v4/channels/${devMattermostChannelId}/posts?page=${page}&per_page=${perPage}`,
    );
  }
}
