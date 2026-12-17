import { describe, expect, it, vi } from "vitest";

import {
  createCorporateWorkerContributions,
  createDeferredGitLabEventsStep,
  reportDevAmbiguousJiraEffects,
} from "../../../apps/worker/src/corporate-contributions.ts";
import * as runtime from "../../../packages/runtime-composition/src/index.ts";
import { pilotNonLocalWorkerKeys } from "../../../packages/runtime-composition/src/pilot/composition.ts";

describe("corporate worker contributions", () => {
  it("rejects local deployments and incomplete ports", () => {
    expect(() =>
      createCorporateWorkerContributions({
        source: { isInitialized: true },
        environment: { profile: "local" },
      } as never),
    ).toThrow("CORPORATE_WORKER_PORTS_REQUIRED");
    expect(() =>
      createCorporateWorkerContributions({
        source: { isInitialized: true },
        environment: { profile: "non-local", environmentScope: "NON_PROD", deployment: {} },
      } as never),
    ).toThrow("CORPORATE_WORKER_PORTS_REQUIRED");
  });

  it("keeps the non-local contribution set closed", () => {
    const contributions = createCorporateWorkerContributions({
      source: { isInitialized: true },
      environment: {
        profile: "non-local",
        environmentScope: "NON_PROD",
        deployment: {
          workspaceId: "workspace",
          projectIds: ["project"],
        },
      },
      grants: [
        {
          binding: {
            provider: "JIRA",
            workspaceId: "workspace",
            projectId: "project",
            connectionRef: { id: "connection", version: 1, contentHash: "hash" },
          },
        },
      ],
      factories: {},
      commands: { guard: { assertCommandAllowed: async () => undefined } },
      connectorAuthority: { authorize: async () => false },
      fences: { current: async () => undefined },
      effectGuard: { assertEffectsAllowed: async () => ({}) },
    } as never);
    expect(contributions.map((entry) => entry.key).sort()).toEqual(
      [...pilotNonLocalWorkerKeys].sort(),
    );
  });
  it("does not construct GitLab or Mattermost workers in the dev Jira-only mode", () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const gitlab = vi.spyOn(runtime, "createGitLabAutomationWorkerSteps");
    const mattermost = vi.spyOn(runtime, "createCorporateMattermostWorkerSteps");
    const factories = {
      jiraTransport: vi.fn(),
      gitlabTransport: vi.fn(),
      mattermostTransport: vi.fn(),
    };
    try {
      const contributions = createCorporateWorkerContributions({
        source: { isInitialized: true },
        environment: {
          profile: "non-local",
          environmentScope: "NON_PROD",
          deployment: { workspaceId: "workspace", projectIds: ["project"] },
        },
        grants: [
          {
            binding: {
              provider: "JIRA",
              workspaceId: "workspace",
              projectId: "project",
              connectionRef: { id: "connection", version: 1, contentHash: "hash" },
            },
          },
        ],
        factories,
        commands: { guard: { assertCommandAllowed: async () => undefined } },
        connectorAuthority: { authorize: async () => false },
        fences: { current: async () => undefined },
        effectGuard: { assertEffectsAllowed: async () => ({}) },
      } as never);
      expect(contributions.map((entry) => entry.key).sort()).toEqual([
        "project-onboarding-probes",
        "qa-jira",
      ]);
      expect(gitlab).not.toHaveBeenCalled();
      expect(mattermost).not.toHaveBeenCalled();
      expect(factories.gitlabTransport).not.toHaveBeenCalled();
      expect(factories.mattermostTransport).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { enabled: "true", projectId: "014a1180-bd9d-4904-9b77-91e917967aaa", expected: true },
    { enabled: "false", projectId: "014a1180-bd9d-4904-9b77-91e917967aaa", expected: false },
    { enabled: "true", projectId: "foreign-project", expected: false },
  ])(
    "enables the demo notification loop only for its explicit scope: $enabled $projectId",
    ({ enabled, projectId, expected }) => {
      vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
      vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
      vi.stubEnv("AWP_DEV_MATTERMOST_ENABLED", enabled);
      try {
        const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
        const contributions = createCorporateWorkerContributions({
          source: { isInitialized: true },
          environment: {
            profile: "non-local",
            environmentScope: "NON_PROD",
            deployment: {
              workspaceId,
              projectIds: [projectId],
              connectorBindings: [{ provider: "jira" }, { provider: "mattermost" }],
            },
          },
          grants: [
            {
              binding: {
                provider: "JIRA",
                workspaceId,
                projectId,
                connectionRef: { id: "connection", version: 1, contentHash: "hash" },
              },
            },
          ],
          factories: {},
          commands: { guard: { assertCommandAllowed: async () => undefined } },
          connectorAuthority: { authorize: async () => false },
          fences: { current: async () => undefined },
          effectGuard: { assertEffectsAllowed: async () => ({}) },
        } as never);
        expect(contributions.some((entry) => entry.key === "mattermost")).toBe(expected);
        expect(contributions.some((entry) => entry.key.startsWith("gitlab"))).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("logs only scoped identifiers for ambiguous effects on every poll", async () => {
    const draftId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const effectId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149104";
    const query = vi.fn().mockResolvedValue([
      {
        draft_id: draftId,
        effect_id: effectId,
        state: "AMBIGUOUS",
        response: "token-canary user@example.com",
      },
      { draft_id: "user@example.com", effect_id: effectId },
    ]);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const source = { query } as never;
      const scope = { workspaceId: "workspace", projectId: "project" };
      await reportDevAmbiguousJiraEffects(source, scope);
      await reportDevAmbiguousJiraEffects(source, scope);
      expect(query).toHaveBeenCalledWith(expect.stringContaining("e.state='AMBIGUOUS'"), [
        "workspace",
        "project",
      ]);
      expect(log).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledWith(
        `code=JIRA_EFFECT_AMBIGUOUS draftId=${draftId} effectId=${effectId} state=AMBIGUOUS`,
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain("token-canary");
      expect(JSON.stringify(log.mock.calls)).not.toContain("user@example.com");
    } finally {
      log.mockRestore();
    }
  });

  it("reports an expired in-progress Jira effect with only safe identifiers", async () => {
    const draftId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const effectId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149104";
    const query = vi
      .fn()
      .mockResolvedValue([
        {
          draft_id: draftId,
          effect_id: effectId,
          state: "EFFECT_IN_PROGRESS",
          secret: "token-canary",
        },
      ]);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await reportDevAmbiguousJiraEffects({ query } as never, {
        workspaceId: "workspace",
        projectId: "project",
      });
      expect(log).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith(
        `code=JIRA_EFFECT_MANUAL_REVIEW_REQUIRED draftId=${draftId} effectId=${effectId} state=EFFECT_IN_PROGRESS`,
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain("token-canary");
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("e.lease_until<=clock_timestamp()"),
        ["workspace", "project"],
      );
    } finally {
      log.mockRestore();
    }
  });

  it("leaves GitLab events pending in the database for a future recipient", async () => {
    const query = vi.fn<(sql: string, params: readonly unknown[]) => Promise<unknown[]>>(
      async () => [{ pending: 3 }],
    );
    const step = createDeferredGitLabEventsStep({ query } as never, {
      workspaceId: "workspace",
      projectIds: ["project"],
    });
    expect(await step.run()).toEqual({ deferred: 3 });
    expect(query.mock.calls[0]?.[0]).toMatch(/^SELECT/);
    expect(query.mock.calls[0]?.[1].slice(1)).toEqual(["workspace", ["project"]]);
  });
});
