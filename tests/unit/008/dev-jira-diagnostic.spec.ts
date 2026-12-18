import { createServer } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  logDevJiraCreateFailure,
  logDevJiraCreateStage,
  safeJiraErrorDetails,
} from "../../../packages/runtime-composition/src/jira/qa-corporate-worker-steps.ts";
import {
  jiraDenyCodes,
  jiraDiagnostic,
  recordJiraDeny,
  recordJiraGuardDeny,
  recordJiraPostSent,
  withDevJiraDiagnostic,
} from "../../../packages/runtime-composition/src/pilot/dev-jira-diagnostic.ts";
import { PinnedNetworkTransport } from "../../../packages/runtime-composition/src/pilot/network-policy.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("dev Jira connector diagnostics", () => {
  it.each(jiraDenyCodes)("emits the closed detail %s", (detail) => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    withDevJiraDiagnostic(() => {
      recordJiraDeny(detail);
      logDevJiraCreateFailure("POST", new Error("private-id"));
    });
    expect(log).toHaveBeenCalledWith(
      `DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=OTHER detail=${detail} errorClass=Error post_sent=false`,
    );
  });

  it.each([
    ["DEPLOYMENT_REVISION_STALE", "DENY_GUARD_DEPLOYMENT_STALE"],
    ["PROJECT_EFFECT_ONBOARDING_VERSION_CONFLICT", "DENY_GUARD_ONBOARDING_VERSION"],
    ["PILOT_PIN_CONFLICT", "DENY_GUARD_FENCE"],
    ["private-id", "DENY_OTHER"],
  ])("preserves a guard denial %s before connector error replacement", (input, expected) => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    withDevJiraDiagnostic(() => {
      recordJiraGuardDeny(new Error(input));
      recordJiraDeny("DENY_OTHER");
      expect(safeJiraErrorDetails(new Error("CORPORATE_CONNECTOR_DENIED"))).toBe(
        `detail=${expected} errorClass=Error`,
      );
      expect(jiraDiagnostic()?.postSent).toBe(false);
    });
  });

  it("isolates concurrent calls and disables tracing outside dev", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const [first, second] = await Promise.all([
      withDevJiraDiagnostic(async () => {
        recordJiraDeny("DENY_TLS");
        await Promise.resolve();
        return jiraDiagnostic()?.detail;
      }),
      withDevJiraDiagnostic(async () => {
        recordJiraDeny("DENY_NETWORK_POLICY");
        await Promise.resolve();
        return jiraDiagnostic()?.detail;
      }),
    ]);
    expect([first, second]).toEqual(["DENY_TLS", "DENY_NETWORK_POLICY"]);
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "production");
    withDevJiraDiagnostic(() => {
      recordJiraDeny("DENY_TLS");
      recordJiraPostSent("POST", "/rest/api/2/issue");
      expect(jiraDiagnostic()).toBeUndefined();
    });
  });

  it("marks a real completed POST at the network transport boundary", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const server = createServer((_request, response) => response.end("{}"));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing test address");
      const origin = `http://127.0.0.1:${address.port}`;
      const transport = new PinnedNetworkTransport({
        ref: { id: "test", version: 1, contentHash: `sha256:${"a".repeat(64)}` },
        mode: "LOCAL_FIXTURE",
        validUntil: new Date(Date.now() + 60_000).toISOString(),
        deadlineMs: 5000,
        maximumRequestBytes: 1024,
        maximumResponseBytes: 1024,
        endpoints: [
          {
            origin,
            addressRanges: ["127.0.0.0/8"],
            routes: [
              { path: "/rest/api/2/issue", match: "EXACT", methods: ["POST"], queryKeys: [] },
            ],
          },
        ],
      });
      await withDevJiraDiagnostic(async () => {
        expect(jiraDiagnostic()?.postSent).toBe(false);
        expect(
          (await transport.fetch(`${origin}/rest/api/2/issue`, { method: "POST", body: "{}" }))
            .status,
        ).toBe(200);
        expect(jiraDiagnostic()?.postSent).toBe(true);
        logDevJiraCreateStage("83c76017-8e71-442d-912c-4b29104e1341", "POST_ID_RECEIVED");
        expect(log).toHaveBeenCalledWith(
          "DEV_JIRA_CREATE code=POST_ID_RECEIVED draftSuffix=104e1341 post_sent=true",
        );
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
