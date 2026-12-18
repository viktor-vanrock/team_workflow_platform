import { describe, expect, it, vi } from "vitest";

import { DenyByDefaultAuthorizationPolicy } from "../../../packages/platform-core/src/index.ts";
import {
  TypeOrmIdentityRepository,
  TypeOrmScopedAccessRepository,
} from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { executeDevMmDmProbe } from "../../../packages/runtime-composition/src/mattermost/dev-mm-dm-probe.ts";
import {
  DevMmDmProbeAuthorization,
  devMmProbeMessage,
  devMmProbeOperatorId,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-dm-probe-authorization.ts";
import { devMmDmProbeNetworkPolicy } from "../../../packages/runtime-composition/src/mattermost/dev-mm-dm-probe-policy.ts";
import { TypeOrmCorporateConnectorAuthority } from "../../../packages/runtime-composition/src/pilot/connector-authority.ts";
import { PinnedNetworkTransport } from "../../../packages/runtime-composition/src/pilot/network-policy.ts";
import type { VaultSecretMapping } from "../../../packages/runtime-composition/src/security/vault-secret-resolver.ts";

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_DM_PROBE_ENABLED: "true",
};
const ref = {
  id: "example",
  version: 1,
  contentHash: `sha256:${"a".repeat(64)}` as `sha256:${string}`,
};
const mapping: VaultSecretMapping = {
  ref,
  secretRef: "secretref://dev/mattermost-write",
  mount: "rndml",
  path: "team-workflow-platform/workspace",
  field: "MATTERMOST_BOT_TOKEN",
  maximumLeaseMs: 1000,
  use: {
    workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
    projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
    servicePrincipalId: "service",
    purpose: "CONNECTOR_WRITE",
    profileRef: ref,
    connectionRef: ref,
    policyRef: ref,
  },
};
const channel = {
  id: "a".repeat(26),
  type: "D",
  name: [devMattermostBotUserId, devMmProbeOperatorId].sort().join("__"),
};
const auth = () => new DevMmDmProbeAuthorization(env, "worker", mapping);

describe("dev DM probe", () => {
  it("fails closed for every flag, wrong component, scope and secret", () => {
    for (const key of Object.keys(env))
      expect(
        () => new DevMmDmProbeAuthorization({ ...env, [key]: "false" }, "worker", mapping),
      ).toThrow();
    expect(() => new DevMmDmProbeAuthorization(env, "api", mapping)).toThrow();
    expect(
      () => new DevMmDmProbeAuthorization(env, "worker", { ...mapping, field: "JIRA_TOKEN" }),
    ).toThrow();
    expect(
      () =>
        new DevMmDmProbeAuthorization(env, "worker", {
          ...mapping,
          use: { ...mapping.use, projectId: "other" },
        }),
    ).toThrow();
  });
  it("permits only the exact pair followed by the exact returned DM and text", () => {
    const gate = auth();
    expect(
      gate.authorizeRequest("POST", "/api/v4/channels/direct", [devMattermostBotUserId, "other"]),
    ).toBe(false);
    expect(
      gate.authorizeRequest("GET", "/api/v4/channels/direct", [
        devMattermostBotUserId,
        devMmProbeOperatorId,
      ]),
    ).toBe(false);
    expect(
      gate.authorizeRequest("POST", "/api/v4/posts", {
        channel_id: channel.id,
        message: devMmProbeMessage,
      }),
    ).toBe(false);
    gate.claim("POST", "/api/v4/channels/direct", [devMattermostBotUserId, devMmProbeOperatorId]);
    expect(
      gate.authorizeRequest("POST", "/api/v4/channels/direct", [
        devMattermostBotUserId,
        devMmProbeOperatorId,
      ]),
    ).toBe(false);
    gate.acceptDirectChannel(channel);
    expect(
      gate.authorizeRequest("POST", "/api/v4/posts", {
        channel_id: "other",
        message: devMmProbeMessage,
      }),
    ).toBe(false);
    expect(
      gate.authorizeRequest("POST", "/api/v4/posts", { channel_id: channel.id, message: "other" }),
    ).toBe(false);
    expect(
      gate.authorizeRequest("POST", "/api/v4/posts", {
        channel_id: channel.id,
        message: devMmProbeMessage,
      }),
    ).toBe(true);
    gate.finish();
    expect(gate.authorizeSecret(mapping.use, mapping, new AbortController().signal)).toBe(false);
  });
  it("does not accept a returned non-DM or another direct channel", () => {
    const gate = auth();
    gate.claim("POST", "/api/v4/channels/direct", [devMattermostBotUserId, devMmProbeOperatorId]);
    expect(() => gate.acceptDirectChannel({ ...channel, name: "other" })).toThrow();
    expect(() => gate.acceptDirectChannel({ ...channel, type: "P" })).toThrow();
  });
  it.each([
    [403, "HTTP_DENIED"],
    [429, "RATE_LIMITED"],
  ] as const)("stops on HTTP %s", async (status, code) => {
    const post = vi.fn(async () => new Response("private body", { status }));
    expect(await executeDevMmDmProbe({ authorization: auth(), post })).toEqual({
      code,
      httpStatus: status,
    });
    expect(post).toHaveBeenCalledTimes(1);
  });
  it("never retries on timeout", async () => {
    const post = vi.fn(async () => {
      throw new DOMException("private", "TimeoutError");
    });
    expect(await executeDevMmDmProbe({ authorization: auth(), post })).toEqual({
      code: "TIMEOUT",
      httpStatus: 0,
    });
    expect(post).toHaveBeenCalledTimes(1);
  });
  it("uses exactly two calls on success", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce(Response.json(channel))
      .mockResolvedValueOnce(Response.json({ id: "ignored" }));
    expect(await executeDevMmDmProbe({ authorization: auth(), post })).toEqual({
      code: "SUCCESS",
      httpStatus: 200,
    });
    expect(post).toHaveBeenCalledTimes(2);
  });
  it("network policy excludes all normal provider calls except probe posts", async () => {
    const { document, ref: policyRef } = devMmDmProbeNetworkPolicy("2099-01-01T00:00:00.000Z");
    const network = new PinnedNetworkTransport(
      { ...document, ref: policyRef },
      { resolve: async () => ["172.20.10.109"] },
    );
    for (const path of ["/api/v4/channels/direct", "/api/v4/posts"])
      expect(await network.authorizeEndpoint(`https://mm.sberdevices.ru${path}`, "POST")).toBe(
        true,
      );
    for (const [path, method] of [
      ["/api/v4/channels/direct", "GET"],
      ["/api/v4/posts?x=1", "POST"],
      ["/api/v4/users/me", "GET"],
    ])
      expect(await network.authorizeEndpoint(`https://mm.sberdevices.ru${path}`, method!)).toBe(
        false,
      );
  });

  it("ordinary command authority still requires a durable command even with probe enabled", async () => {
    const binding = {
      ...mapping.use,
      ref,
      provider: "MATTERMOST",
      mode: "CORPORATE",
      endpoint: "https://mm.sberdevices.ru",
      expiresAt: "2099-01-01T00:00:00.000Z",
      routes: [],
    };
    vi.spyOn(TypeOrmIdentityRepository.prototype, "findByVerifiedSubject").mockResolvedValue({
      id: "service",
      kind: "SERVICE",
    } as never);
    vi.spyOn(TypeOrmScopedAccessRepository.prototype, "getWorkspace").mockResolvedValue({
      state: "ACTIVE",
    } as never);
    vi.spyOn(TypeOrmScopedAccessRepository.prototype, "getProject").mockResolvedValue({
      state: "ACTIVE",
      classification: {},
    } as never);
    vi.spyOn(TypeOrmScopedAccessRepository.prototype, "authorizationFacts").mockResolvedValue(
      {} as never,
    );
    vi.spyOn(DenyByDefaultAuthorizationPolicy.prototype, "decide").mockReturnValue({
      allowed: true,
    } as never);
    try {
      const authority = new TypeOrmCorporateConnectorAuthority(
        { query: vi.fn().mockResolvedValue([{}]) } as never,
        [
          {
            binding,
            integrationBindingRef: ref,
            serviceIdentity: { issuer: "issuer", subject: "subject", serviceKey: "service" },
            permissions: { CONNECTOR_WRITE: "notification.send" },
          },
        ] as never,
      );
      expect(
        await authority.authorize(
          binding as never,
          "CONNECTOR_WRITE",
          new AbortController().signal,
        ),
      ).toBe(false);
      const gate = auth();
      expect(
        gate.authorizeRequest("POST", "/api/v4/posts", {
          channel_id: "project-channel",
          message: "ordinary notification",
        }),
      ).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
