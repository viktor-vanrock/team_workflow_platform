import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { describe, expect, it, vi } from "vitest";

import {
  devOnboardingBindingRef,
  devOnboardingViewAllowed,
} from "../../../apps/api/src/extensions/onboarding/published-http.ts";
import { createQaProxy } from "../../../apps/api/src/workspace/qa-proxy.ts";
import { integrationConfigurationHash } from "../../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
const root = `/qa-api/api/v1/workspaces/${devQaWorkspaceId}/projects/${devQaProjectId}`;

describe("development onboarding access", () => {
  it("returns only the current hash-verified fixed demo binding when onboarding has no ref", async () => {
    const id = "0f8d6676-95bd-4fc2-bda8-bf6d9f149104";
    const content = {
      id,
      revisionId: "revision",
      workspaceId: devQaWorkspaceId,
      projectId: devQaProjectId,
      version: 1,
      key: "demo",
      entries: [],
    };
    const hash = integrationConfigurationHash("project_integration_binding", content);
    const row = {
      id,
      workspace_id: devQaWorkspaceId,
      project_id: devQaProjectId,
      current_published_version: 1,
      row_version: 7,
      version: 1,
      status: "PUBLISHED",
      content,
      content_hash: hash,
    };
    const query = vi.fn<(sql: string, parameters: unknown[]) => Promise<(typeof row)[]>>(
      async () => [row],
    );
    const manager = { query } as never;
    const run = (environment = env, project = devQaProjectId) =>
      devOnboardingBindingRef(manager, devQaWorkspaceId, project, environment, undefined);
    expect(await run()).toEqual({ id, version: 1, contentHash: hash, rowVersion: 7 });
    expect(query.mock.calls[0]?.[1]).toEqual([devQaWorkspaceId, devQaProjectId, id]);
    for (const environment of [
      { ...env, AWP_ENVIRONMENT: "" },
      { ...env, AWP_SUPERADMIN_ENVIRONMENT: "" },
    ])
      expect(await run(environment)).toBeUndefined();
    expect(await run(env, "other")).toBeUndefined();
    for (const change of [
      { id: "other" },
      { project_id: "other" },
      { current_published_version: 2 },
      { version: 2 },
      { status: "DRAFT" },
      { content_hash: `sha256:${"0".repeat(64)}` },
    ]) {
      query.mockResolvedValueOnce([{ ...row, ...change }]);
      expect(await run()).toBeUndefined();
    }
    query.mockResolvedValueOnce([]);
    expect(await run()).toBeUndefined();
    const existing = { id: "another-binding", version: 3, contentHash: hash };
    query.mockResolvedValueOnce([{ row_version: 9 }] as never);
    expect(
      await devOnboardingBindingRef(manager, devQaWorkspaceId, devQaProjectId, env, existing),
    ).toEqual({ ...existing, rowVersion: 9 });
  });
  it("limits the row version view to both flags and the exact demo scope", () => {
    expect(devOnboardingViewAllowed(devQaWorkspaceId, devQaProjectId, env)).toBe(true);
    expect(devOnboardingViewAllowed(devQaWorkspaceId, devQaProjectId, {})).toBe(false);
    expect(
      devOnboardingViewAllowed(devQaWorkspaceId, devQaProjectId, {
        ...env,
        AWP_ENVIRONMENT: "PROD",
      }),
    ).toBe(false);
    expect(
      devOnboardingViewAllowed(devQaWorkspaceId, devQaProjectId, {
        ...env,
        AWP_SUPERADMIN_ENVIRONMENT: "prod",
      }),
    ).toBe(false);
    expect(devOnboardingViewAllowed(devQaWorkspaceId, "other", env)).toBe(false);
    expect(devOnboardingViewAllowed("other", devQaProjectId, env)).toBe(false);
  });

  it("forwards only the three demo routes and retains the session check", async () => {
    const seen: string[] = [];
    const upstream = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.end("ok");
    });
    await new Promise<void>((resolve) => {
      upstream.listen(0, "127.0.0.1", resolve);
    });
    const interactionSession = vi.fn(async () => ({}) as never);
    const handler = createQaProxy(
      `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      { interactionSession },
      env,
    );
    const handlerWithoutFlags = createQaProxy(
      `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      { interactionSession },
      {},
    );
    const server = createServer((req, res) => {
      void (req.headers["x-no-dev"] ? handlerWithoutFlags : handler)(req, res);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      for (const [method, suffix] of [
        ["GET", "/onboarding"],
        ["POST", "/bindings/binding-1/validate"],
        ["GET", "/pilot/health"],
      ] as const) {
        expect((await fetch(base + root + suffix, { method })).status).toBe(200);
        expect(
          (await fetch(base + root + suffix, { method, headers: { "x-no-dev": "1" } })).status,
        ).toBe(404);
      }
      expect(seen).toHaveLength(3);
      expect(interactionSession).toHaveBeenCalledTimes(3);
      expect(
        (await fetch(base + root.replace(devQaProjectId, "other") + "/onboarding")).status,
      ).toBe(404);
      expect((await fetch(base + root + "/onboarding", { method: "POST" })).status).toBe(404);
      interactionSession.mockRejectedValueOnce(new Error("denied"));
      expect((await fetch(base + root + "/onboarding")).status).toBe(401);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
        new Promise<void>((resolve) => {
          upstream.close(() => resolve());
        }),
      ]);
    }
  });
});
