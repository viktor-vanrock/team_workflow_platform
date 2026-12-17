import { describe, expect, it, vi } from "vitest";

import { createDevGitLabTransport } from "../../../apps/api/src/extensions/dev-gitlab-transport.ts";

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_GITLAB_ENABLED: "true",
};
const scope = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
};
const root = "https://git.sberdevices.ru/api/v4/projects/141564/merge_requests";

describe("dev GitLab read-only transport", () => {
  it("allows only the four read routes and does not follow redirects", async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
    const fetcher = createDevGitLabTransport(env, scope, send);
    for (const url of [
      `${root}?search=RNDB2C-100&in=title&state=all&scope=all&page=1&per_page=20`,
      `${root}/42`,
      `${root}/42/commits?page=1&per_page=20`,
      `${root}/42/pipelines?page=1&per_page=20`,
    ])
      await fetcher(url);
    expect(send).toHaveBeenCalledTimes(4);
    for (const call of send.mock.calls)
      expect(call[1]).toMatchObject({ method: "GET", redirect: "manual" });
  });

  it("rejects paths, queries, methods and origins before calling the network", async () => {
    const send = vi.fn(async () => new Response("{}"));
    const fetcher = createDevGitLabTransport(env, scope, send);
    for (const url of [
      `${root}/42/notes`,
      `${root}/abc`,
      `${root}/42/commits/1`,
      `${root}/../pipelines`,
      `${root}/%2e%2e/pipelines`,
      `${root}//42`,
      `${root}/42%2fcommits`,
      `${root}/42?search=x`,
      `${root}?token=x`,
      `${root}?page=1&page=2`,
      `${root.replace("141564", "1")}/42`,
      root.replace("git.sberdevices.ru", "other.test"),
      `${root}#fragment`,
    ])
      await expect(fetcher(url)).rejects.toThrow("DEV_GITLAB_DENIED");
    await expect(fetcher(root, { method: "POST" })).rejects.toThrow("DEV_GITLAB_DENIED");
    await expect(fetcher(root, { redirect: "follow" })).rejects.toThrow("DEV_GITLAB_DENIED");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects redirect responses without following them", async () => {
    const send = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: "https://other.test" } }),
    );
    await expect(createDevGitLabTransport(env, scope, send)(root)).rejects.toThrow(
      "DEV_GITLAB_REDIRECT_DENIED",
    );
    expect(send).toHaveBeenCalledOnce();
  });

  it("requires all flags and the exact workspace and project", () => {
    const send = vi.fn(async () => new Response("{}"));
    for (const key of Object.keys(env))
      expect(() => createDevGitLabTransport({ ...env, [key]: undefined }, scope, send)).toThrow(
        "DEV_GITLAB_DENIED",
      );
    expect(() => createDevGitLabTransport(env, { ...scope, workspaceId: "other" }, send)).toThrow(
      "DEV_GITLAB_DENIED",
    );
    expect(() => createDevGitLabTransport(env, { ...scope, projectId: "other" }, send)).toThrow(
      "DEV_GITLAB_DENIED",
    );
    expect(send).not.toHaveBeenCalled();
  });
});
