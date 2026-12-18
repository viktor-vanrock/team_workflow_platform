import { createServer } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createJiraDialect,
  JiraHttpRequestCreatePort,
  JiraRestClient,
} from "../../../packages/connector-jira/src/index.ts";
import {
  logDevJiraCreateFailure,
  logDevJiraCreateStage,
  safeJiraErrorDetails,
} from "../../../packages/runtime-composition/src/jira/qa-corporate-worker-steps.ts";
import {
  devJiraHttpDiagnostic,
  jiraDenyCodes,
  jiraDiagnostic,
  recordJiraDeny,
  recordJiraGuardDeny,
  recordJiraHttpBytes,
  recordJiraHttpReauth,
  recordJiraHttpResponse,
  recordJiraLease,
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
      `DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=OTHER detail=${detail} errorClass=Error post_sent=false leaseRemainingMs=unknown responseReceived=false httpStatus=0 bodyBytes=0 elapsedMs=0 reauthAfterResponse=not_reached parsed=fail hasId=false`,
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

  it("records rounded remaining lease independently per call", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    vi.spyOn(Date, "now").mockReturnValue(10_000);
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    await withDevJiraDiagnostic(async () => {
      recordJiraLease(new Date(130_499));
      await devJiraHttpDiagnostic.run("CREATE", async () => {});
      logDevJiraCreateStage("83c76017-8e71-442d-912c-4b29104e1341", "JIRA_CREATED");
    });
    expect(log.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringContaining("leaseRemainingMs=120000"),
      expect.stringContaining("leaseRemainingMs=120000"),
    ]);
    await withDevJiraDiagnostic(async () => {
      await devJiraHttpDiagnostic.run("READ", async () => {});
    });
    expect(log.mock.calls[2]![0]).toContain("leaseRemainingMs=unknown");
  });

  it("rounds elapsed time for requests without a response and copies it into failure diagnostics", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    vi.spyOn(performance, "now").mockReturnValueOnce(10).mockReturnValueOnce(12_365);
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    await withDevJiraDiagnostic(async () => {
      await expect(
        devJiraHttpDiagnostic.run("CREATE", async () => {
          throw new Error("private");
        }),
      ).rejects.toThrow("private");
      logDevJiraCreateFailure("POST", new Error("private"));
    });
    expect(log.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringContaining("responseReceived=false httpStatus=0 bodyBytes=0 elapsedMs=12400"),
      expect.stringContaining("responseReceived=false httpStatus=0 bodyBytes=0 elapsedMs=12400"),
    ]);
  });

  it("records response, parsed ID and the pre-response and reauthorization failures separately", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(performance, "now").mockReturnValue(0);
    await withDevJiraDiagnostic(async () => {
      await devJiraHttpDiagnostic.run("CREATE", async () => {
        recordJiraHttpResponse("POST", "/rest/api/2/issue", 201);
        recordJiraHttpBytes("POST", "/rest/api/2/issue", 50);
        recordJiraHttpReauth(true);
        devJiraHttpDiagnostic.parsed({ id: "private", key: "private", self: "private" });
      });
      await expect(
        devJiraHttpDiagnostic.run("CREATE", async () => {
          recordJiraHttpResponse("POST", "/rest/api/2/issue", 201);
          recordJiraDeny("DENY_GUARD_FENCE");
          recordJiraHttpReauth(false);
          throw new Error("private");
        }),
      ).rejects.toThrow("private");
      logDevJiraCreateFailure("POST", new Error("private"));
      await expect(
        devJiraHttpDiagnostic.run("CREATE", async () => {
          throw new Error("private");
        }),
      ).rejects.toThrow("private");
    });
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.startsWith("DEV_JIRA_HTTP"))).toEqual([
      "DEV_JIRA_HTTP step=CREATE leaseRemainingMs=unknown responseReceived=true httpStatus=201 bodyBytes=50 elapsedMs=0 reauthAfterResponse=allowed parsed=ok hasId=true",
      "DEV_JIRA_HTTP step=CREATE leaseRemainingMs=unknown responseReceived=true httpStatus=201 bodyBytes=0 elapsedMs=0 reauthAfterResponse=denied parsed=fail hasId=false detail=DENY_GUARD_FENCE",
      "DEV_JIRA_HTTP step=CREATE leaseRemainingMs=unknown responseReceived=false httpStatus=0 bodyBytes=0 elapsedMs=0 reauthAfterResponse=not_reached parsed=fail hasId=false",
    ]);
    expect(lines[2]).toContain(
      "responseReceived=true httpStatus=201 bodyBytes=0 elapsedMs=0 reauthAfterResponse=denied parsed=fail hasId=false detail=DENY_GUARD_FENCE",
    );
    expect(lines.join("\n")).not.toContain("private");
  });

  it("marks a real completed POST at the network transport boundary", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(performance, "now").mockReturnValue(0);
    const server = createServer((_request, response) => {
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "10001", key: "QA-1", self: "private" }));
    });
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
        const port = new JiraHttpRequestCreatePort({
          client: new JiraRestClient({
            baseUrl: origin,
            environment: "LOCAL",
            allowedOrigins: [origin],
            transport: transport.fetch,
          }),
          dialect: createJiraDialect("jira-dc-10-v2"),
          projectId: "100",
          issueTypeId: "1",
          markerFieldId: "customfield_1",
          httpDiagnostic: devJiraHttpDiagnostic,
        });
        await expect(port.create({ fields: {}, marker: "effect" })).resolves.toEqual({
          externalEntityId: "10001",
        });
        expect(
          log.mock.calls
            .map(([line]) => String(line))
            .filter((line) => line.startsWith("DEV_JIRA_HTTP")),
        ).toEqual([
          `DEV_JIRA_HTTP step=CREATE leaseRemainingMs=unknown responseReceived=true httpStatus=201 bodyBytes=${Buffer.byteLength(JSON.stringify({ id: "10001", key: "QA-1", self: "private" }))} elapsedMs=0 reauthAfterResponse=not_reached parsed=ok hasId=true`,
        ]);
        expect(jiraDiagnostic()?.postSent).toBe(true);
        logDevJiraCreateStage("83c76017-8e71-442d-912c-4b29104e1341", "POST_ID_RECEIVED");
        expect(log).toHaveBeenCalledWith(
          "DEV_JIRA_CREATE code=POST_ID_RECEIVED draftSuffix=104e1341 post_sent=true leaseRemainingMs=unknown",
        );
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
