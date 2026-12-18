import { describe, expect, it, vi } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import {
  devBootstrapProjectId,
  devBootstrapWorkspaceId,
} from "../../../tools/deploy/dev-bootstrap-policies.mts";
import {
  networkDeadlineDiagnosticCode,
  publishDevNetworkDeadlinePolicy,
} from "../../../tools/deploy/dev-network-deadline-bootstrap.mts";
import { devRuntimeBootstrapStep } from "../../../tools/deploy/dev-runtime-bootstrap.mts";

const fixture = vi.hoisted(() => ({
  previous: {
    ref: { id: "network", version: 1, contentHash: "" },
    document: { deadlineMs: 5000 },
    validUntil: "2099-01-01T00:00:00.000Z",
  },
  current: vi.fn(),
  publish: vi.fn(),
}));
vi.mock("../../../tools/deploy/dev-jira-network-bootstrap.mts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  generateDevJiraNetworkPolicy: () => fixture.previous,
}));
vi.mock("../../../packages/platform-persistence-typeorm/src/index.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  RuntimeConfigurationRepository: class {
    current = fixture.current;
    publish = fixture.publish;
  },
}));

describe("network deadline diagnostics", () => {
  it("publishes a revision when PostgreSQL returns row_version as a string", async () => {
    fixture.previous.ref.contentHash = pilotContentHash(fixture.previous.document);
    const body = {
      schemaVersion: 1,
      workspaceId: devBootstrapWorkspaceId,
      kind: "NETWORK_POLICY",
      ref: fixture.previous.ref,
      document: fixture.previous.document,
      projectIds: [devBootstrapProjectId],
      publishedBy: "actor",
      validUntil: fixture.previous.validUntil,
    };
    const row = {
      semantic_body: body,
      publication_hash: pilotContentHash(body),
      content_hash: fixture.previous.ref.contentHash,
      kind: "NETWORK_POLICY",
      published_by: "actor",
      valid_until: new Date(fixture.previous.validUntil),
      project_ids: [devBootstrapProjectId],
    };
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM identities")) return [{ id: "actor", kind: "SERVICE" }];
      if (sql.includes("FROM runtime_configuration_headers"))
        return [
          {
            current_version: 1,
            current_hash: fixture.previous.ref.contentHash,
            state: "PUBLISHED",
            kind: "NETWORK_POLICY",
            row_version: "1",
          },
        ];
      if (sql.includes("array_agg")) return [row];
      return [];
    });
    fixture.current.mockReset().mockResolvedValue({});
    fixture.publish.mockReset().mockResolvedValue(undefined);
    const source = {
      transaction: async (_level: string, action: (manager: unknown) => unknown) =>
        action({ query }),
    };
    const result = await publishDevNetworkDeadlinePolicy(source as never, {}, false, false);
    expect(result.version).toBe(2);
    expect(fixture.publish).toHaveBeenCalledOnce();
    expect(fixture.publish.mock.calls[0]?.[2]).toBe(1);
  });

  it("rejects a PostgreSQL bigint row version string in the real repository", async () => {
    const { RuntimeConfigurationRepository } = await vi.importActual<
      typeof import("../../../packages/platform-persistence-typeorm/src/index.ts")
    >("../../../packages/platform-persistence-typeorm/src/index.ts");
    const document = { deadlineMs: 25_000 };
    const manager = { queryRunner: { isTransactionActive: true }, query: vi.fn() };
    const publication = {
      schemaVersion: 1,
      workspaceId: devBootstrapWorkspaceId,
      projectIds: [devBootstrapProjectId],
      kind: "NETWORK_POLICY",
      ref: {
        id: "qa-jira-network",
        version: 2,
        contentHash: pilotContentHash(document) as `sha256:${string}`,
      },
      document,
      publishedBy: "00000000-0000-4000-8000-000000000001",
      publishedAt: new Date().toISOString(),
      validUntil: "2099-01-01T00:00:00.000Z",
      correlationId: "test",
    } as const;
    const repository = new RuntimeConfigurationRepository();
    await expect(
      repository.publish(manager as never, publication, "1" as unknown as number),
    ).rejects.toThrow("RUNTIME_CONFIGURATION_INVALID");
    expect(manager.query).not.toHaveBeenCalled();
    manager.query.mockRejectedValue(new Error("REACHED_QUERY"));
    await expect(repository.publish(manager as never, publication, 1)).rejects.toThrow(
      "REACHED_QUERY",
    );
  });

  it.each([
    ["missing", "NETWORK_DEADLINE_PREV_MISSING"],
    ["ref", "NETWORK_DEADLINE_PREV_REF"],
    ["hash", "NETWORK_DEADLINE_PREV_HASH"],
    ["publisher", "NETWORK_DEADLINE_PREV_PUBLISHER"],
    ["validity", "NETWORK_DEADLINE_PREV_VALIDITY"],
    ["scope", "NETWORK_DEADLINE_SCOPE"],
    ["head", "NETWORK_DEADLINE_HEAD_MISMATCH"],
    ["rowVersion", "NETWORK_DEADLINE_ROW_VERSION_INVALID"],
    ["validator", "NETWORK_DEADLINE_VALIDATOR"],
    ["repository", "NETWORK_DEADLINE_REPOSITORY"],
  ])("classifies %s without changing the thrown error", async (scenario, expected) => {
    fixture.previous.ref.contentHash = pilotContentHash(fixture.previous.document);
    const actor = "actor";
    const body = {
      schemaVersion: 1,
      workspaceId: devBootstrapWorkspaceId,
      kind: "NETWORK_POLICY",
      ref: fixture.previous.ref,
      document: fixture.previous.document,
      projectIds: [devBootstrapProjectId],
      publishedBy: actor,
      validUntil: fixture.previous.validUntil,
    };
    const row = {
      semantic_body: body,
      publication_hash: pilotContentHash(body),
      content_hash: fixture.previous.ref.contentHash,
      kind: "NETWORK_POLICY",
      published_by: actor,
      valid_until: new Date(fixture.previous.validUntil),
      project_ids: [devBootstrapProjectId],
    };
    const head = {
      current_version: 1,
      current_hash: fixture.previous.ref.contentHash,
      state: "PUBLISHED",
      kind: "NETWORK_POLICY",
      row_version: scenario === "rowVersion" ? "1.0" : 1,
    };
    if (scenario === "ref") row.kind = "OTHER";
    if (scenario === "hash") row.content_hash = "bad";
    if (scenario === "publisher") row.published_by = "other";
    if (scenario === "validity") row.valid_until = new Date("2098-01-01");
    if (scenario === "scope") row.project_ids = [];
    if (scenario === "head") head.current_hash = "bad";
    const error = new Error(
      scenario === "repository" ? "private details" : "RUNTIME_CONFIGURATION_INVALID",
    );
    fixture.current.mockReset().mockResolvedValue({});
    fixture.publish.mockReset().mockRejectedValue(error);
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM identities")) return [{ id: actor, kind: "SERVICE" }];
      if (sql.includes("FROM runtime_configuration_headers")) return [head];
      if (sql.includes("array_agg")) return scenario === "missing" ? [] : [row];
      return [];
    });
    const source = {
      transaction: async (_level: string, action: (manager: unknown) => unknown) =>
        action({ query }),
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let caught: unknown;
    try {
      await devRuntimeBootstrapStep("JIRA_NETWORK_DEADLINE", () =>
        publishDevNetworkDeadlinePolicy(source as never, {}, false, false),
      );
    } catch (failure) {
      caught = failure;
    }
    expect(networkDeadlineDiagnosticCode(caught)).toBe(expected);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      `DEV_RUNTIME_BOOTSTRAP_STEP step=JIRA_NETWORK_DEADLINE code=${expected} errorClass=Error`,
    );
    if (["validator", "repository"].includes(scenario)) expect(caught).toBe(error);
    else if (scenario === "rowVersion") expect(caught).toMatchObject({ message: expected });
    else expect(caught).toMatchObject({ message: "DEV_JIRA_NETWORK_POLICY_CONFLICT" });
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
    log.mockRestore();
  });
});
