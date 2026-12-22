import { describe, expect, it, vi } from "vitest";

import {
  createCorporateWorkerContributions,
  createDeferredGitLabEventsStep,
  createDevAmbiguousJiraEffectReporter,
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

  it("runs the scoped dev Jira refresh only when explicitly enabled", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    vi.stubEnv("AWP_DEV_JIRA_STATUS_REFRESH_ENABLED", "true");
    const recover = vi.fn().mockResolvedValue(0);
    const read = vi.fn().mockResolvedValue(1);
    const schedule = vi.fn().mockResolvedValue(1);
    try {
      vi.spyOn(runtime, "createCorporateJiraAuthoritativeReadHandler").mockReturnValue({ read: vi.fn() } as never);
      vi.spyOn(runtime, "createCorporateJiraAuthoritativeReadWorker").mockReturnValue({ recover, run: read } as never);
      vi.spyOn(runtime, "createCorporateJiraBoundRefreshScheduler").mockReturnValue({ run: schedule } as never);
      vi.spyOn(runtime, "createQaJiraCorporateWorkerSteps").mockReturnValue({
        recovery: { run: vi.fn().mockResolvedValue(0) },
        dispatcher: { run: vi.fn() },
        commands: { run: vi.fn().mockResolvedValue(0) },
      } as never);
      const contributions = createCorporateWorkerContributions({
        source: { isInitialized: true, query: vi.fn().mockResolvedValue([]) },
        environment: { profile: "non-local", environmentScope: "NON_PROD", deployment: {
          workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
          projectIds: ["014a1180-bd9d-4904-9b77-91e917967aaa"],
        } },
        grants: [], factories: {}, commands: { guard: { assertCommandAllowed: vi.fn() } },
        connectorAuthority: { authorize: vi.fn() }, fences: { current: vi.fn() },
        effectGuard: { assertEffectsAllowed: vi.fn() },
      } as never);
      const jira = contributions.find((entry) => entry.key === "qa-jira")!;
      await jira.recovery.run();
      await jira.commands.run();
      expect(recover).toHaveBeenCalledOnce();
      expect(schedule).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledOnce();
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

  it("rate limits each ambiguous effect and logs only the draft suffix", async () => {
    const draftId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const effectId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149104";
    const query = vi.fn().mockResolvedValue([
      {
        draft_id: draftId,
        effect_id: effectId,
        state: "AMBIGUOUS",
        response: "token-canary user@example.com",
      },
      {
        draft_id: "014a1180-bd9d-4904-9b77-91e917961234",
        effect_id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149105",
        state: "AMBIGUOUS",
      },
      { draft_id: "user@example.com", effect_id: effectId },
    ]);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const source = { query } as never;
      const scope = { workspaceId: "workspace", projectId: "project" };
      const report = createDevAmbiguousJiraEffectReporter(source, scope);
      await report();
      await report();
      clock.mockReturnValue(1_299_999);
      await report();
      expect(log).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(1_300_000);
      await report();
      expect(query).toHaveBeenCalledWith(expect.stringContaining("e.state='AMBIGUOUS'"), [
        "workspace",
        "project",
      ]);
      expect(log).toHaveBeenCalledTimes(4);
      expect(log).toHaveBeenCalledWith("code=JIRA_EFFECT_AMBIGUOUS draftSuffix=17967aaa");
      expect(JSON.stringify(log.mock.calls)).not.toContain(draftId);
      expect(JSON.stringify(log.mock.calls)).not.toContain(effectId);
      expect(JSON.stringify(log.mock.calls)).not.toContain("token-canary");
      expect(JSON.stringify(log.mock.calls)).not.toContain("user@example.com");
    } finally {
      log.mockRestore();
      clock.mockRestore();
    }
  });

  it("reports an expired in-progress Jira effect with only safe identifiers", async () => {
    const draftId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const effectId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149104";
    const query = vi.fn().mockResolvedValue([
      {
        draft_id: draftId,
        effect_id: effectId,
        state: "EFFECT_IN_PROGRESS",
        secret: "token-canary",
      },
    ]);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const report = createDevAmbiguousJiraEffectReporter({ query } as never, {
        workspaceId: "workspace",
        projectId: "project",
      });
      await report();
      expect(log).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith(
        "code=JIRA_EFFECT_MANUAL_REVIEW_REQUIRED draftSuffix=17967aaa",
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
