import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertCurrentDevQaCreateConfiguration,
  assertCurrentQaOperationalConfiguration,
  PublishedQaSessionRuntime,
  type QaSessionRuntimeAuthority,
} from "../../../packages/runtime-composition/src/pilot/manual-session-runtime.ts";

const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` as const });
const pins = {
  workspaceId: "workspace",
  projectId: "project",
  bindingRef: ref("binding"),
  profileRef: ref("profile"),
  connectionRef: ref("connection"),
};
const actor = {
  kind: "HUMAN" as const,
  principalId: "human",
  issuer: "issuer",
  subject: "subject",
};
const authority = (
  authorize: QaSessionRuntimeAuthority["authorize"],
): QaSessionRuntimeAuthority => ({
  workspaceId: pins.workspaceId,
  projectId: pins.projectId,
  actor,
  authorize,
});

describe("008 manual session runtime configuration", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("denies before configuration SQL when current authorization or scope is invalid", async () => {
    let queries = 0;
    const source = {
      query: async <T>(): Promise<T> => {
        queries++;
        throw new Error("SQL_MUST_NOT_RUN");
      },
    };
    const runtime = new PublishedQaSessionRuntime([pins], { assertEffectsAllowed: async () => {} });
    await expect(
      runtime.profiles(
        source,
        authority(async () => {
          throw new Error("REVOKED");
        }),
        pins.bindingRef,
        "qa.session.plan",
      ),
    ).rejects.toThrow("QA_SESSION_CONFIGURATION_DENIED");
    await expect(
      runtime.profiles(
        source,
        {
          ...authority(async () => ({ actor, basis: {} as never, scope: pins })),
          projectId: "foreign",
        },
        pins.bindingRef,
        "qa.session.plan",
      ),
    ).rejects.toThrow("QA_SESSION_CONFIGURATION_DENIED");
    expect(queries).toBe(0);
  });
  it("requires current queue permission and effect admission even when the local queue flag is false", async () => {
    vi.stubEnv("AWP_QUEUE_STATIC_CONTOUR", "false");
    let queries = 0;
    let effects = 0;
    const permissions: string[] = [];
    const runtime = new PublishedQaSessionRuntime([pins], {
      assertEffectsAllowed: async () => {
        effects++;
      },
    });
    const manager = {
      query: async () => {
        queries++;
        return [];
      },
    };
    const hook = runtime.admission(manager as never, {
      ...authority(async (permission) => {
        permissions.push(permission);
        throw new Error("CURRENT_CORE_DENY");
      }),
      correlationId: "correlation",
      causationId: "cause",
    });
    const previous = { workspaceId: pins.workspaceId, projectId: pins.projectId, id: "session" };
    await expect(hook.admit(previous as never, previous as never)).rejects.toThrow(
      "QA_SESSION_CONFIGURATION_DENIED",
    );
    expect(permissions).toEqual(["queue.work-admit"]);
    expect(queries).toBe(0);
    expect(effects).toBe(0);
  });

  it("checks create and read only for the fixed dev demo while preserving the session transition requirement", async () => {
    const query = vi.fn().mockResolvedValue([{ header_id: "profile", version: 1 }]);
    const source = { query };
    const demoPins = {
      ...pins,
      workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
      projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
    };
    const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
    await assertCurrentDevQaCreateConfiguration(source as never, demoPins, env);
    expect(JSON.parse(query.mock.calls[0]![1][13])).toEqual([
      { operation: "request.create", effect: "WRITE" },
      { operation: "request.read", effect: "READ" },
    ]);
    await assertCurrentQaOperationalConfiguration(source as never, demoPins);
    expect(JSON.parse(query.mock.calls[1]![1][13])).toEqual([
      { operation: "request.transition", effect: "WRITE" },
    ]);
    for (const [flags, target] of [
      [{ ...env, AWP_ENVIRONMENT: "PROD" }, demoPins],
      [{ ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" }, demoPins],
      [env, { ...demoPins, workspaceId: "other" }],
      [env, { ...demoPins, projectId: "other" }],
    ] as const) {
      await expect(
        assertCurrentDevQaCreateConfiguration(source as never, target, flags),
      ).rejects.toThrow("QA_SESSION_CONFIGURATION_DENIED");
    }
    expect(query).toHaveBeenCalledTimes(2);
    query.mockResolvedValueOnce([]);
    await expect(
      assertCurrentDevQaCreateConfiguration(source as never, demoPins, env),
    ).rejects.toThrow("QA_SESSION_CONFIGURATION_DENIED");
  });

  it("binds effect admission to the verified session actor", async () => {
    const seen = vi.fn(() => ({
      assertEffectsAllowed: async () => {
        throw new Error("FENCE_REVOKED");
      },
    }));
    const runtime = new PublishedQaSessionRuntime([pins], seen);
    const authorize = async () =>
      ({
        actor,
        scope: pins,
        basis: {
          kind: "PROJECT",
          membershipRef: { id: "member", version: 1 },
          roleAssignmentRefs: [{ id: "role", version: 1 }],
          entitlementRefs: [{ id: "entitlement", version: 1 }],
        },
      }) as never;
    const manager = { query: async () => [{ header_id: "profile", version: 1 }] };
    const context = { ...authority(authorize), correlationId: "correlation", causationId: "cause" };
    const session = {
      workspaceId: pins.workspaceId,
      projectId: pins.projectId,
      id: "session",
      targetSnapshot: { bindingRef: pins.bindingRef, profileRefs: [pins.profileRef] },
    };
    await expect(
      runtime.admission(manager as never, context).admit(session as never, session as never),
    ).rejects.toThrow("FENCE_REVOKED");
    expect(seen).toHaveBeenCalledWith(context);
  });
});
