import { devMattermostBotUserId } from "./dev-mattermost-policy.ts";
import type { DevMmPollAuthorization } from "./dev-mm-poll-authorization.ts";
import { DevMmPollHttpError, devMmPollRetryAfter } from "./dev-mm-poll-http.ts";

const identifier = /^[a-z0-9]{26}$/u;

export async function openDevMmClarificationHttp(input: {
  authorization: DevMmPollAuthorization;
  authorId: string;
  channelId: string;
  assertActive: () => Promise<boolean>;
  get: (path: string) => Promise<Response>;
  post: (path: string, body: unknown) => Promise<Response>;
  clock?: () => number;
}) {
  if (!identifier.test(input.channelId) || !identifier.test(input.authorId))
    throw new Error("DEV_MM_CLARIFICATION_INPUT_INVALID");
  const gate = input.authorization.clarificationRead(input.authorId);
  const active = async () => {
    if (!(await input.assertActive())) throw new Error("DEV_MM_CLARIFICATION_ACCESS_DENIED");
  };
  const read = async (response: Response): Promise<unknown> => {
    if (!response.ok) {
      const retry =
        response.status === 429
          ? devMmPollRetryAfter(response.headers.get("retry-after"), (input.clock ?? Date.now)())
          : 0;
      await response.body?.cancel();
      throw new DevMmPollHttpError(
        response.status === 429 ? "RATE_LIMITED" : "HTTP_ERROR",
        response.status,
        retry,
      );
    }
    try {
      return (await response.json()) as unknown;
    } catch {
      throw new DevMmPollHttpError("RESPONSE_INVALID", response.status);
    }
  };
  try {
    await active();
    const path = "/api/v4/channels/direct";
    const body = [devMattermostBotUserId, input.authorId];
    gate.claimDirect("POST", path, body);
    const channel = await read(await input.post(path, body));
    await active();
    gate.acceptDirectChannel(channel);
    if ((channel as { id: string }).id !== input.channelId)
      throw new Error("DEV_MM_CLARIFICATION_ACCESS_DENIED");
  } catch (error) {
    gate.close();
    throw error;
  }
  return {
    async page(page: number, perPage: number): Promise<unknown> {
      if (!Number.isInteger(page) || page < 0 || page > 9 || perPage !== 50)
        throw new Error("DEV_MM_CLARIFICATION_ACCESS_DENIED");
      const path = `/api/v4/channels/${input.channelId}/posts?page=${page}&per_page=${perPage}`;
      await active();
      if (!gate.authorizeGet(path)) throw new Error("DEV_MM_CLARIFICATION_ACCESS_DENIED");
      const value = await read(await input.get(path));
      await active();
      if (!gate.authorizeGet(path)) throw new Error("DEV_MM_CLARIFICATION_ACCESS_DENIED");
      return value;
    },
    close: () => gate.close(),
  };
}
