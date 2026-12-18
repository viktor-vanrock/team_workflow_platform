import "../../../apps/api/node_modules/reflect-metadata/Reflect.js";

import { describe, expect, it, vi } from "vitest";

import { QaSessionGuard } from "../../../apps/api/src/extensions/qa-api-authorization.ts";
import { QaPackController } from "../../../apps/api/src/extensions/qa-pack.controller.ts";

const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";

async function request(ceiling: "PUBLIC" | "INTERNAL" = "INTERNAL") {
  const value = { headers: {}, method: "POST" };
  await new QaSessionGuard({ authenticate: async () => async (input) => ({
    actor: { kind: "HUMAN" as const, principalId: "human", issuer: "issuer", subject: "subject" },
    scope: input.scope, classificationCeiling: ceiling,
    basis: { kind: "PROJECT" as const, policyVersion: "current", membershipRef: { id: "m", version: 1 },
      roleAssignmentRefs: [{ id: "r", version: 1 }], entitlementRefs: [{ id: "e", version: 1 }], skillContext: "NOT_APPLICABLE" as const },
  }) }).canActivate({ switchToHttp: () => ({ getRequest: () => value }) } as never);
  return value;
}

describe("dev GitLab API", () => {
  it("requires an authorized visible QA request and INTERNAL ceiling", async () => {
    const search = vi.fn(async () => ({ matches: [], incomplete: false }));
    const controller = new QaPackController({} as never, {} as never, "DURABLE_WORKER", {} as never, undefined, undefined, search);
    vi.spyOn(controller, "backlog").mockResolvedValue({ items: [{ requestExtension: { workItemId: "work" } }] } as never);
    const response = { setHeader: vi.fn() };
    await expect(controller.gitlabSearch(await request(), workspaceId, projectId, "work", { query: "RNDB2C-100" }, response)).resolves.toEqual({ matches: [], incomplete: false });
    expect(response.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(search).toHaveBeenCalledOnce();
    await expect(controller.gitlabSearch(await request(), workspaceId, projectId, "other", { query: "RNDB2C-100" }, response)).rejects.toThrow();
    await expect(controller.gitlabSearch(await request(), "other", projectId, "work", { query: "RNDB2C-100" }, response)).rejects.toThrow();
    await expect(controller.gitlabSearch(await request(), workspaceId, "other", "work", { query: "RNDB2C-100" }, response)).rejects.toThrow();
    await expect(controller.gitlabSearch(await request("PUBLIC"), workspaceId, projectId, "work", { query: "RNDB2C-100" }, response)).rejects.toThrow();
    await expect(controller.gitlabSearch({ headers: {}, method: "POST" }, workspaceId, projectId, "work", { query: "RNDB2C-100" }, response)).rejects.toThrow();
    expect(search).toHaveBeenCalledOnce();
  });

  it("does not expose provider errors or accept extra payload fields", async () => {
    const search = vi.fn(async () => { throw new Error("secret user@example.com"); });
    const controller = new QaPackController({} as never, {} as never, "DURABLE_WORKER", {} as never, undefined, undefined, search);
    vi.spyOn(controller, "backlog").mockResolvedValue({ items: [{ requestExtension: { workItemId: "work" } }] } as never);
    const response = { setHeader: vi.fn() };
    await expect(controller.gitlabSearch(await request(), workspaceId, projectId, "work", { query: "RNDB2C-100", extra: "x" }, response)).rejects.toThrow("DEV_GITLAB_INPUT_INVALID");
    await expect(controller.gitlabSearch(await request(), workspaceId, projectId, "work", { query: "RNDB2C-100" }, response)).rejects.toThrow("DEV_GITLAB_SEARCH_UNAVAILABLE");
  });
});
