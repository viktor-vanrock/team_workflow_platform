import { afterEach, describe, expect, it, vi } from "vitest";

import {
  logDevMattermostNotification,
  observeDevMattermostSend,
  recordDevMattermostSend,
} from "../../../packages/runtime-composition/src/mattermost/dev-notification-diagnostic.ts";

afterEach(() => vi.restoreAllMocks());

describe("dev Mattermost notification diagnostics", () => {
  it("records each stage once per command and prints only a validated suffix", async () => {
    const keys = new Set<string>();
    const query = vi.fn(async (sql: string, args: string[]) => {
      if (sql.startsWith("INSERT")) {
        const key = `${args[0]}:${args[1]}`;
        if (keys.has(key)) return [];
        keys.add(key);
        return [{ message_id: args[1] }];
      }
      return [{ source_event_ref: "draft:c1e6a897-7cbd-4f15-b8c6-25afdc613f42:confirmed:1" }];
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const source = { query };
    const command = {
      id: "private-command",
      workspaceId: "workspace",
      projectId: "project",
      source: { notificationIntentId: "private-intent" },
    };
    await logDevMattermostNotification(source as never, command as never, "PICKED", "OK");
    await logDevMattermostNotification(source as never, command as never, "PICKED", "OK");
    await logDevMattermostNotification(
      source as never,
      command as never,
      "POST_FAILED",
      "HTTP_403",
      403,
    );
    expect(log.mock.calls).toEqual([
      ["DEV_MM_NOTIFY stage=PICKED code=OK httpStatus=0 draftSuffix=dc613f42"],
      ["DEV_MM_NOTIFY stage=POST_FAILED code=HTTP_403 httpStatus=403 draftSuffix=dc613f42"],
    ]);
  });

  it("tracks only the posts request and only inside its observation", async () => {
    const first = { sent: false };
    const second = { sent: false };
    recordDevMattermostSend("POST", "/api/v4/posts");
    await Promise.all([
      observeDevMattermostSend(first, async () => recordDevMattermostSend("POST", "/api/v4/posts")),
      observeDevMattermostSend(second, async () => recordDevMattermostSend("GET", "/api/v4/posts")),
    ]);
    expect(first.sent).toBe(true);
    expect(second.sent).toBe(false);
  });
});
