import { afterEach, describe, expect, it, vi } from "vitest";

import { createDevJiraMaintenance } from "../../../apps/worker/src/dev-jira-maintenance.ts";
import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";

const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const bindingId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149104";
const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
const reference = (id: string, content: object) => ({
  id,
  version: 1,
  contentHash: pilotContentHash(content),
});

function fixture() {
  const connection = { key: "connection" };
  const connectionRef = reference("connection", connection);
  const profile = {
    connectionRef: { id: connectionRef.id, version: 1 },
    capabilityConfigurations: [
      {
        capabilityKey: "operational-work-item",
        exactContractVersion: "1.0.0",
        environmentScopes: ["NON_PROD"],
        operations: [{ operation: "request.create" }, { operation: "request.read" }],
      },
    ],
  };
  const profileRef = reference("profile", profile);
  const binding = {
    entries: ["QA_REQUEST_AUTHORITY", "SOURCE_CONTEXT"].map((logicalRole) => ({
      logicalRole,
      capabilityKey: "operational-work-item",
      exactContractVersion: "1.0.0",
      environmentScope: "NON_PROD",
      profileRef,
    })),
  };
  const bindingRef = reference(bindingId, binding);
  let outcome = "VALID";
  let invalidBinding = false;
  let held = true;
  const inserted: Record<string, unknown>[] = [];
  const query = vi.fn(async (sql: string, parameters: unknown[] = []) => {
    if (sql.includes("pg_try_advisory")) return [{ held }];
    if (sql.includes("FROM project_integration_binding_headers")) {
      expect(parameters).toEqual([workspaceId, projectId, bindingId]);
      return invalidBinding
        ? []
        : [{ version: 1, content: binding, content_hash: bindingRef.contentHash }];
    }
    if (sql.includes("FROM integration_validation_reports"))
      return [
        {
          id: "report",
          outcome,
          subject_version: 1,
          content_hash: bindingRef.contentHash,
          report: { status: outcome },
        },
      ];
    if (sql.includes("FROM connector_profile_headers"))
      return [{ content: profile, content_hash: profileRef.contentHash }];
    if (sql.includes("FROM connection_headers"))
      return [{ content: connection, content_hash: connectionRef.contentHash }];
    if (sql.includes("min(observed_at)")) return [{ count: 0, oldest: null }];
    if (sql.includes("INSERT INTO capability_probe_results")) {
      inserted.push(JSON.parse(String(parameters[17])) as Record<string, unknown>);
      return [];
    }
    throw new Error("unexpected query");
  });
  const source = {
    transaction: async (run: (manager: { query: typeof query }) => Promise<unknown>) =>
      await run({ query }),
  };
  const observe = vi.fn(async () => ({ status: "AVAILABLE" as const, safeIssueCodes: [] }));
  const authorize = vi.fn(async () => true);
  const input = {
    source: source as never,
    env,
    scope: { workspaceId, projectIds: [projectId] },
    observe,
    authorize,
  };
  return {
    input,
    inserted,
    observe,
    query,
    setOutcome: (value: string) => {
      outcome = value;
    },
    setInvalidBinding: () => {
      invalidBinding = true;
    },
    setHeld: (value: boolean) => {
      held = value;
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("demo Jira service maintenance", () => {
  it("writes both service observations with 15-minute TTL and no onboarding changes", async () => {
    const test = fixture();
    await createDevJiraMaintenance(test.input).run();
    expect(test.inserted.map((item) => item.operation)).toEqual(["request.create", "request.read"]);
    for (const item of test.inserted) {
      expect(item.actorKind).toBe("SERVICE");
      expect(Date.parse(String(item.validUntil)) - Date.parse(String(item.observedAt))).toBe(
        900_000,
      );
    }
    expect(test.query.mock.calls.every(([sql]) => !sql.toLowerCase().includes("onboarding"))).toBe(
      true,
    );
  });
  it("does nothing without either flag or outside the exact workspace and project", async () => {
    const test = fixture();
    for (const input of [
      { ...test.input, env: { AWP_SUPERADMIN_ENVIRONMENT: "dev" } },
      { ...test.input, env: { AWP_ENVIRONMENT: "NON_PROD" } },
      { ...test.input, scope: { workspaceId: "other", projectIds: [projectId] } },
      { ...test.input, scope: { workspaceId, projectIds: ["other"] } },
    ])
      await createDevJiraMaintenance(input).run();
    expect(test.query).not.toHaveBeenCalled();
  });
  it("rejects an absent fixed binding or a non-VALID latest report without evidence", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const test = fixture();
    test.setOutcome("INVALID");
    await createDevJiraMaintenance(test.input).run();
    expect(test.inserted).toEqual([]);
    expect(log).toHaveBeenCalledWith("DEV_JIRA_MAINTENANCE code=REPORT_INVALID");
    test.setInvalidBinding();
    await createDevJiraMaintenance(test.input).run();
    expect(log).toHaveBeenCalledWith("DEV_JIRA_MAINTENANCE code=BINDING_INVALID");
    expect(test.observe).not.toHaveBeenCalled();
  });
  it("records UNAVAILABLE instead of AVAILABLE when Jira fails", async () => {
    const test = fixture();
    test.observe.mockRejectedValue(new Error("secret"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await createDevJiraMaintenance(test.input).run();
    expect(test.inserted.map((item) => item.status)).toEqual(["UNAVAILABLE", "UNAVAILABLE"]);
    expect(log).toHaveBeenCalledWith("DEV_JIRA_MAINTENANCE code=PROVIDER_UNAVAILABLE");
  });
  it("does not commit evidence if the binding changes during observation", async () => {
    const test = fixture();
    vi.spyOn(console, "log").mockImplementation(() => {});
    test.observe.mockImplementation(async () => {
      test.setInvalidBinding();
      return { status: "AVAILABLE", safeIssueCodes: [] };
    });
    await createDevJiraMaintenance(test.input).run();
    expect(test.inserted).toEqual([]);
  });
  it("limits repeated attempts to five-minute intervals", async () => {
    const test = fixture();
    let time = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => time);
    const worker = createDevJiraMaintenance(test.input);
    await worker.run();
    await worker.run();
    expect(test.observe).toHaveBeenCalledTimes(2);
    time += 300_000;
    await worker.run();
    expect(test.observe).toHaveBeenCalledTimes(4);
  });
  it("does not probe when another replica holds the database lock", async () => {
    const test = fixture();
    test.setHeld(false);
    await createDevJiraMaintenance(test.input).run();
    expect(test.inserted).toEqual([]);
    expect(test.observe).not.toHaveBeenCalled();
  });
});
