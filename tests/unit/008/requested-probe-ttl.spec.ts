import { afterEach, describe, expect, it, vi } from "vitest";

import { qaValidationCapabilityRequirementSetV3 } from "../../../packages/competency-qa/src/capability-requirements-v2.ts";
import {
  DenyByDefaultAuthorizationPolicy,
  pilotContentHash,
} from "../../../packages/platform-core/src/index.ts";
import { TypeOrmScopedAccessRepository } from "../../../packages/platform-persistence-typeorm/src/identity-access.repository.ts";
import { ProjectBindingRepository } from "../../../packages/platform-persistence-typeorm/src/project-binding.repository.ts";
import { createRequestedCapabilityProbeWorker } from "../../../packages/runtime-composition/src/onboarding/requested-probe-worker.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

afterEach(() => vi.restoreAllMocks());

describe("requested probe evidence TTL", () => {
  const demo = { workspaceId: devQaWorkspaceId, projectId: devQaProjectId };
  const flags = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };

  it("maps the two validate keys to create and read", () => {
    const keys = ["jira-qa-request-authority", "jira-source-context"];
    const targets = qaValidationCapabilityRequirementSetV3.requirements
      .filter((requirement) => keys.includes(requirement.requirementKey))
      .flatMap((requirement) => requirement.operations);
    expect(targets).toEqual(["request.create", "request.read"]);
  });

  it.each([
    ["demo", demo, flags, 900_000],
    ["ordinary mode", demo, {}, 120_000],
    ["without NON_PROD", demo, { AWP_SUPERADMIN_ENVIRONMENT: "dev" }, 120_000],
    ["without dev", demo, { AWP_ENVIRONMENT: "NON_PROD" }, 120_000],
    ["different workspace", { ...demo, workspaceId: "other-workspace" }, flags, 120_000],
    ["different project", { ...demo, projectId: "other-project" }, flags, 120_000],
  ])(
    "persists create and read observations with the expected TTL: %s",
    async (_name, scope, env, ttl) => {
      const reference = (id: string, content: unknown) => ({
        id,
        version: 1,
        contentHash: pilotContentHash(content),
      });
      const connection = { name: "connection" };
      const connectionRef = reference("connection", connection);
      const profile = {
        connectionRef,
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
      const entries = ["QA_REQUEST_AUTHORITY", "SOURCE_CONTEXT"].map((logicalRole) => ({
        logicalRole,
        profileRef,
        capabilityKey: "operational-work-item",
        exactContractVersion: "1.0.0",
        environmentScope: "NON_PROD",
      }));
      const binding = { entries };
      const bindingRef = reference("binding", binding);
      const report = { status: "VALID" };
      const validationReportRef = reference("report", report);
      const targets = entries.map((entry, index) => ({
        ...scope,
        ...entry,
        bindingRef,
        profileRef,
        connectionRef,
        validationReportRef,
        operation: index === 0 ? "request.create" : "request.read",
      }));
      const job = {
        schemaVersion: 1,
        requestId: "request",
        ...scope,
        actor: { kind: "HUMAN", principalId: "principal" },
        validationReportRef,
        targets,
        createdAt: "2026-12-17T00:00:00.000Z",
      };
      const row = {
        request_id: job.requestId,
        semantic_body: job,
        content_hash: pilotContentHash(job),
      };
      const manager = {
        query: vi.fn(async (sql: string) => {
          if (
            sql.includes("SELECT id FROM identities") ||
            sql.includes("SELECT p.classification_key")
          )
            return [{}];
          if (sql.includes("FROM integration_validation_reports"))
            return [
              {
                id: "report",
                report,
                outcome: "VALID",
                content_hash: bindingRef.contentHash,
                subject_version: 1,
              },
            ];
          if (sql.includes("FROM project_integration_binding_revisions"))
            return [{ content: binding, content_hash: bindingRef.contentHash }];
          if (sql.includes("FROM connector_profile_headers"))
            return [{ content: profile, content_hash: profileRef.contentHash }];
          if (sql.includes("FROM connection_headers"))
            return [{ content: connection, content_hash: connectionRef.contentHash }];
          if (sql.includes("SELECT request_id FROM capability_probe_requests"))
            return [{ request_id: "request" }];
          return [];
        }),
      };
      const source = {
        query: vi.fn(async () => [row]),
        transaction: vi.fn(async (...args: unknown[]) =>
          (args.at(-1) as (value: unknown) => Promise<unknown>)(manager),
        ),
      };
      vi.spyOn(TypeOrmScopedAccessRepository.prototype, "authorizationFacts").mockResolvedValue({
        roleAssignments: [{ roleKey: "system-administrator", ref: { id: "role", version: 1 } }],
      } as never);
      vi.spyOn(TypeOrmScopedAccessRepository.prototype, "getProject").mockResolvedValue({
        classification: {},
      } as never);
      vi.spyOn(DenyByDefaultAuthorizationPolicy.prototype, "decide").mockReturnValue({
        allowed: true,
        basis: { roleAssignmentRefs: [{ id: "role", version: 1 }] },
      } as never);
      const append = vi
        .spyOn(ProjectBindingRepository.prototype, "appendCapabilityProbe")
        .mockResolvedValue();
      const worker = createRequestedCapabilityProbeWorker(source as never, {
        deadlineMs: 1000,
        validForMs: 120_000,
        devDemoEnvironment: env,
        authorize: async () => true,
        observe: async () => ({ status: "AVAILABLE", safeIssueCodes: [] }),
      });
      expect(await worker.run()).toEqual({ completed: 1, rejected: 0, probes: 2 });
      expect(append).toHaveBeenCalledTimes(2);
      const probes = append.mock.calls.map(([value]) => value);
      expect(probes.map((value) => value.operation)).toEqual(["request.create", "request.read"]);
      for (const probe of probes)
        expect(Date.parse(probe.validUntil) - Date.parse(probe.observedAt)).toBe(ttl);
    },
  );

  it("keeps the ordinary policy maximum at ten minutes even in demo mode", () => {
    expect(() =>
      createRequestedCapabilityProbeWorker({} as never, {
        deadlineMs: 1000,
        validForMs: 600_000,
        devDemoEnvironment: flags,
      }),
    ).not.toThrow();
    expect(() =>
      createRequestedCapabilityProbeWorker({} as never, {
        deadlineMs: 1000,
        validForMs: 600_001,
        devDemoEnvironment: flags,
      }),
    ).toThrow("PROBE_POLICY_INVALID");
  });
});
