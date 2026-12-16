import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

import type { DataSource } from "typeorm";
import { afterEach, expect, it, vi } from "vitest";

import { digest } from "../../../apps/api/src/extensions/onboarding/durable-http.ts";
import { PublishedOnboardingInterceptor } from "../../../apps/api/src/extensions/onboarding/published-http.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

const { firstValueFrom, of } = createRequire(resolve("apps/api/package.json"))("rxjs") as {
  firstValueFrom: (value: unknown) => Promise<unknown>;
  of: (
    value: unknown,
  ) => ReturnType<Parameters<PublishedOnboardingInterceptor["intercept"]>[1]["handle"]>;
};

afterEach(() => vi.unstubAllEnvs());

it("returns the current binding head version only for the dev demo projection", async () => {
  const fixture = JSON.parse(
    readFileSync(
      "specs/007-project-onboarding-evidence-security/contracts/examples/positive/manual-onboarding-package.json",
      "utf8",
    ),
  ) as Record<string, unknown>;
  const { contentHash: _ignored, ...fields } = fixture;
  void _ignored;
  const semantic = { ...fields, workspaceId: devQaWorkspaceId, projectId: devQaProjectId };
  const body = { ...semantic, contentHash: digest(semantic) };
  const query = vi.fn(async (sql: string) =>
    sql.includes("project_onboarding_revisions")
      ? [{ semantic_body: body, content_hash: body.contentHash }]
      : [{ row_version: 9 }],
  );
  const source = {
    transaction: async (_isolation: string, callback: (manager: unknown) => unknown) =>
      callback({ query }),
  } as unknown as DataSource;
  const response = { statusCode: 200, status: vi.fn(), setHeader: vi.fn() };
  const request = {
    params: { workspaceId: devQaWorkspaceId, projectId: devQaProjectId },
    headers: {},
    method: "GET",
  };
  const context = {
    getHandler: () => ({ name: "onboarding" }),
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as Parameters<PublishedOnboardingInterceptor["intercept"]>[0];
  const interceptor = new PublishedOnboardingInterceptor(source);
  const next = {
    handle: () =>
      of({
        resultRef: { id: "revision", version: fixture.version, contentHash: body.contentHash },
      }),
  };

  vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
  vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
  const demo = await firstValueFrom(interceptor.intercept(context, next));
  expect(demo).toMatchObject({ bindingRef: { ...(fixture.bindingRef as object), rowVersion: 9 } });
  vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "prod");
  const normal = await firstValueFrom(interceptor.intercept(context, next));
  expect(normal).toMatchObject({ bindingRef: fixture.bindingRef });
  expect((normal as { bindingRef: Record<string, unknown> }).bindingRef).not.toHaveProperty(
    "rowVersion",
  );
  expect(
    query.mock.calls.filter(([sql]) => sql.includes("project_integration_binding_headers")),
  ).toHaveLength(1);
});
