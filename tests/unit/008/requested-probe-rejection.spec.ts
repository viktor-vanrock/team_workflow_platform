import { expect, it, vi } from "vitest";

import { createRequestedCapabilityProbeWorker } from "../../../packages/runtime-composition/src/onboarding/requested-probe-worker.ts";

it("reports a rejected stale request once after persisting the rejection", async () => {
  const job = { requestId: "request", workspaceId: "workspace", projectId: "project", targets: [] };
  const row = {
    request_id: "request",
    semantic_body: job,
    content_hash: "bad",
    claim_token: "claim",
  };
  const manager = {
    query: vi.fn(async (sql: string) =>
      sql.startsWith("SELECT request_id FROM capability_probe_requests")
        ? [{ request_id: "request" }]
        : [],
    ),
  };
  const source = {
    query: vi.fn(async () => [row]),
    transaction: vi.fn(async (...args: unknown[]) => {
      const work = args.at(-1) as (manager: unknown) => Promise<unknown>;
      return work(manager);
    }),
  };
  const onRejected = vi.fn();
  const worker = createRequestedCapabilityProbeWorker(source as never, {
    deadlineMs: 100,
    validForMs: 1000,
    onRejected,
  });
  expect(await worker.run()).toEqual({ completed: 0, rejected: 1, probes: 0 });
  expect(onRejected).toHaveBeenCalledOnce();
  expect(onRejected).toHaveBeenCalledWith(job, "REQUEST_INVALID");
  expect(
    manager.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE capability_probe_requests")),
  ).toBe(true);
});
