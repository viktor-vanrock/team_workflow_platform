import { describe, expect, it, vi } from "vitest";

import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { deliverDevMmCreateResult } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-result-delivery.ts";
import { DevMmPollAuthorization } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-authorization.ts";

const result = { id: "11111111-1111-4111-8111-111111111111", authorId: "a".repeat(26),
  principalId: "22222222-2222-4222-8222-222222222222", channelId: "b".repeat(26),
  state: "CREATED" as const, issueKey: "RNDB2C-1" };
const lease = { owner: "owner", fence: "1", initialized: true, anchorPostId: null };

function fixture() {
  let reserved = false;
  let allowed = true;
  const checkCreateResult = vi.fn(async (_lease: unknown, _result: unknown, reserve: boolean) => {
    if (!allowed) return false;
    if (!reserve) return true;
    if (reserved) return false;
    reserved = true;
    return true;
  });
  const gate = { claim: vi.fn(), acceptDirectChannel: vi.fn(), close: vi.fn() };
  const post = vi.fn(async (path: string, body: unknown) => path.endsWith("/direct")
    ? Response.json({ id: result.channelId })
    : Response.json({ id: "c".repeat(26), channel_id: result.channelId, user_id: devMattermostBotUserId,
      message: (body as { message: string }).message, root_id: "", type: "", delete_at: 0 }));
  const input = { store: { renew: vi.fn(), checkCreateResult }, lease, result,
    authorization: { directDelivery: () => gate }, post };
  return { input: input as unknown as Parameters<typeof deliverDevMmCreateResult>[0], post, gate,
    revoke: () => { allowed = false; }, checkCreateResult };
}

describe("Mattermost creation result delivery", () => {
  it("reserves before posting and never posts the same result twice", async () => {
    const test = fixture();
    expect(await deliverDevMmCreateResult(test.input)).toBe("DELIVERED");
    expect(await deliverDevMmCreateResult(test.input)).toBe("SKIPPED");
    expect(test.post.mock.calls.filter(([path]) => path === "/api/v4/posts")).toHaveLength(1);
    expect(test.checkCreateResult).toHaveBeenCalledWith(lease, result, true);
  });

  it("does not retry a post with an unknown outcome", async () => {
    const test = fixture();
    test.post.mockImplementationOnce(async () => Response.json({ id: result.channelId }))
      .mockRejectedValueOnce(new Error("timeout"));
    expect(await deliverDevMmCreateResult(test.input)).toBe("UNKNOWN");
    expect(await deliverDevMmCreateResult(test.input)).toBe("SKIPPED");
    expect(test.post.mock.calls.filter(([path]) => path === "/api/v4/posts")).toHaveLength(1);
  });

  it("does not send when permission is revoked", async () => {
    const test = fixture();
    test.revoke();
    expect(await deliverDevMmCreateResult(test.input)).toBe("SKIPPED");
    expect(test.post).not.toHaveBeenCalled();
  });

  it("does not post if access changes after reservation", async () => {
    const test = fixture();
    test.checkCreateResult.mockImplementationOnce(async () => true).mockImplementationOnce(async () => true)
      .mockImplementationOnce(async () => false);
    expect(await deliverDevMmCreateResult(test.input)).toBe("UNKNOWN");
    expect(test.post.mock.calls.filter(([path]) => path === "/api/v4/posts")).toHaveLength(0);
  });

  it("does not retry after a failure between reservation and posting", async () => {
    const test = fixture();
    vi.mocked(test.input.store.renew).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("lease lost"));
    expect(await deliverDevMmCreateResult(test.input)).toBe("UNKNOWN");
    expect(await deliverDevMmCreateResult(test.input)).toBe("SKIPPED");
    expect(test.post.mock.calls.filter(([path]) => path === "/api/v4/posts")).toHaveLength(0);
  });

  it("rejects a substituted direct channel before reserving or posting", async () => {
    const test = fixture();
    const ref = { id: "test", version: 1, contentHash: `sha256:${"a".repeat(64)}` };
    const mapping = { ref, secretRef: "secretref://dev/mattermost-write", mount: "rndml",
      path: "team-workflow-platform/workspace", field: "MATTERMOST_BOT_TOKEN", maximumLeaseMs: 1000,
      use: { workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c", projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
        servicePrincipalId: "service", purpose: "CONNECTOR_WRITE", profileRef: ref, connectionRef: ref, policyRef: ref } };
    test.input.authorization = new DevMmPollAuthorization({ AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_DEV_MATTERMOST_ENABLED: "true", AWP_DEV_HERMES_MM_POLLING_ENABLED: "true" }, "worker", mapping as never);
    test.post.mockResolvedValueOnce(Response.json({ id: "d".repeat(26), type: "D",
      name: [devMattermostBotUserId, result.authorId].sort().join("__") }));
    expect(await deliverDevMmCreateResult(test.input)).toBe("SKIPPED");
    expect(test.checkCreateResult).not.toHaveBeenCalledWith(lease, result, true);
    expect(test.post.mock.calls.filter(([path]) => path === "/api/v4/posts")).toHaveLength(0);
  });
});
