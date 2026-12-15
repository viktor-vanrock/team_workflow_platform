import { describe, expect, it } from "vitest";

import { createRequestedCapabilityProbeWorker } from "../../../packages/runtime-composition/src/onboarding/requested-probe-worker.ts";
import { startBindingHttpFixture } from "../../support/007-binding-http-fixture.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "validation to worker evidence",
  () => {
    it.each(POSTGRES_TEST_IMAGES)(
      "persists create evidence only after the worker processes validation on %s",
      async (image) => {
        const fixture = await startBindingHttpFixture(image);
        try {
          const binding = await fixture.coreDraft();
          const response = await fixture.send(
            `bindings/${binding.id}/validate`,
            {
              bindingVersion: binding.version,
              bindingContentHash: binding.contentHash,
              probeKeys: ["jira-qa-request-authority"],
            },
            "validate-jira-evidence",
            1,
          );
          expect(response).toMatchObject({ status: 201, body: { outcome: "VALID" } });
          const evidence = async () =>
            await fixture.source.query(
              "SELECT operation,semantic_body FROM capability_probe_results WHERE workspace_id=$1 AND project_id=$2 AND binding_ref->>'id'=$3 ORDER BY operation",
              [fixture.scope.workspaceId, fixture.scope.projectId, binding.id],
            );
          expect(await evidence()).toEqual([]);
          const observed: string[] = [];
          const worker = createRequestedCapabilityProbeWorker(fixture.source, {
            deadlineMs: 1000,
            validForMs: 120_000,
            authorize: async () => true,
            observe: async (target) => {
              observed.push(target.operation);
              return { status: "AVAILABLE", safeIssueCodes: [] };
            },
          });
          expect(await worker.run()).toEqual({ completed: 1, rejected: 0, probes: 2 });
          expect(observed).toContain("request.create");
          const rows = (await evidence()) as {
            operation: string;
            semantic_body: { operation: string; status: string };
          }[];
          expect(rows).toHaveLength(2);
          expect(
            rows.find((row) => row.operation === "request.create")?.semantic_body,
          ).toMatchObject({ operation: "request.create", status: "AVAILABLE" });
        } finally {
          await fixture.close();
        }
      },
      120_000,
    );
  },
);
