import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { RuntimeConfigurationRepository } from "@awp/platform-persistence-typeorm";

import { type OutboundNetworkPolicy,PinnedNetworkTransport } from "../pilot/network-policy.ts";
import type { CorporateVaultConnectorConfiguration } from "../security/corporate-vault-connectors.ts";
import { PublishedVaultSecretAuthorization } from "../security/published-vault-authorization.ts";
import { VaultHttpClient, type VaultWorkloadCredentials } from "../security/vault-http-client.ts";
import { secretAllowedUseHash, VaultSecretResolver } from "../security/vault-secret-resolver.ts";
import { devMattermostBotUserId, devMattermostEndpoint } from "./dev-mattermost-policy.ts";
import {
  DevMmDmProbeAuthorization,
  devMmProbeMessage,
  devMmProbeOperatorId,
} from "./dev-mm-dm-probe-authorization.ts";
import { devMmDmProbeNetworkPolicy } from "./dev-mm-dm-probe-policy.ts";

export type DevMmProbeCode =
  "SUCCESS" | "HTTP_DENIED" | "RATE_LIMITED" | "HTTP_ERROR" | "TIMEOUT" | "FAILED";
export type DevMmProbeResult = Readonly<{ code: DevMmProbeCode; httpStatus: number }>;

export async function executeDevMmDmProbe(input: {
  authorization: DevMmDmProbeAuthorization;
  post: (path: string, body: unknown) => Promise<Response>;
}): Promise<DevMmProbeResult> {
  let status = 0;
  try {
    const send = async (path: string, body: unknown) => {
      input.authorization.claim("POST", path, body);
      status = 0;
      const response = await input.post(path, body);
      status = response.status;
      if (!response.ok) {
        await response.body?.cancel();
        return undefined;
      }
      return response;
    };
    const direct = await send("/api/v4/channels/direct", [
      devMattermostBotUserId,
      devMmProbeOperatorId,
    ]);
    if (direct) {
      const channel: unknown = await direct.json();
      input.authorization.acceptDirectChannel(channel);
      const post = await send("/api/v4/posts", {
        channel_id: (channel as { id: string }).id,
        message: devMmProbeMessage,
      });
      if (post) {
        await post.body?.cancel();
        return { code: "SUCCESS", httpStatus: status };
      }
    }
    return {
      code:
        status === 429
          ? "RATE_LIMITED"
          : status === 401 || status === 403
            ? "HTTP_DENIED"
            : "HTTP_ERROR",
      httpStatus: status,
    };
  } catch (error) {
    const timedOut =
      error instanceof Error &&
      (error.name === "TimeoutError" ||
        error.name === "AbortError" ||
        ("category" in error && error.category === "TIMEOUT"));
    return { code: timedOut ? "TIMEOUT" : "FAILED", httpStatus: status };
  } finally {
    input.authorization.finish();
  }
}

export async function runDevMmDmProbe(input: {
  source: DataSource;
  env: NodeJS.ProcessEnv;
  config: CorporateVaultConnectorConfiguration;
  vaultNetwork: PinnedNetworkTransport;
  credentials: VaultWorkloadCredentials;
  validUntil: string;
  ca?: string;
}): Promise<DevMmProbeResult> {
  const entries = input.config.connectors.filter(
    ({ grant }) => grant.binding.provider === "MATTERMOST",
  );
  if (entries.length !== 1 || entries[0]!.credentials.length !== 1)
    throw new Error("DEV_MM_PROBE_CONFIGURATION_INVALID");
  const entry = entries[0]!;
  const credential = entry.credentials[0]!;
  const mapping = credential.credential.mapping;
  const authorization = new DevMmDmProbeAuthorization(input.env, "worker", mapping);
  const { document, ref } = devMmDmProbeNetworkPolicy(input.validUntil);
  let result: DevMmProbeResult = { code: "FAILED", httpStatus: 0 };
  try {
    await input.source.transaction("REPEATABLE READ", async (manager) => {
      const published = await new RuntimeConfigurationRepository().current(
        manager,
        mapping.use,
        ref,
        "NETWORK_POLICY",
      );
      if (published.projectIds.length !== 1 || published.validUntil !== input.validUntil)
        throw new Error("DEV_MM_PROBE_POLICY_INVALID");
    });
    const network = new PinnedNetworkTransport(
      { ...document, ref } as OutboundNetworkPolicy,
      input.ca ? { tls: { ca: input.ca } } : {},
    );
    const secretAuthorization = new PublishedVaultSecretAuthorization(
      input.source,
      input.config.policyRef,
      [{ mapping, approvedMappingHash: credential.approvedMappingHash }],
      async (use, signal) => authorization.authorizeSecret(use, mapping, signal),
      1000,
      { component: "worker", env: input.env },
    );
    const vault = new VaultHttpClient({
      baseUrl: input.config.vault.vaultOrigin,
      namespace: input.config.vault.namespace,
      mode: "CORPORATE",
      deadlineMs: input.config.vault.deadlineMs,
      maximumResponseBytes: input.config.vault.maximumResponseBytes,
      network: input.vaultNetwork,
      credentials: input.credentials,
      authorizeEndpoint: async (request, signal) =>
        request.method === "GET" &&
        request.url ===
          `${input.config.vault.vaultOrigin}/v1/${mapping.mount}/data/${mapping.path}${mapping.secretVersion === undefined ? "" : `?version=${mapping.secretVersion}`}` &&
        request.use.allowedUseHash === secretAllowedUseHash(mapping) &&
        (await secretAuthorization.authorize(mapping.use, mapping, signal)),
    });
    const resolver = new VaultSecretResolver(
      vault,
      mapping.use,
      [mapping],
      secretAuthorization,
      Date.now,
      { component: "worker", env: input.env },
    );
    result = await executeDevMmDmProbe({
      authorization,
      post: async (path, body) => {
        const signal = AbortSignal.timeout(10_000);
        const lease = await resolver.resolve(
          mapping.secretRef,
          secretAllowedUseHash(mapping),
          signal,
        );
        return await lease.withMaterial(new Date(), (bytes) => {
          const token = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          if (!token || /[\p{Cc} ]/u.test(token)) throw new Error("DEV_MM_PROBE_SECRET_INVALID");
          return network.fetch(`${devMattermostEndpoint().origin}${path}`, {
            method: "POST",
            signal,
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              accept: "application/json",
            },
            body: JSON.stringify(body),
            redirect: "error",
          });
        });
      },
    });
  } finally {
    authorization.finish();
    const correlation = randomUUID();
    await input.source.query(
      "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'dev.mattermost.dm-probe',$5,$6,$1,$1,NULL,'INTERNAL',$7)",
      [
        correlation,
        mapping.use.workspaceId,
        mapping.use.projectId,
        {
          kind: "SERVICE",
          principalId: mapping.use.servicePrincipalId,
          serviceKey: "dev-mattermost-connector",
        },
        result.code === "SUCCESS" ? "SUCCEEDED" : "FAILED",
        result.code,
        { httpStatus: result.httpStatus },
      ],
    );
    console.log(`DEV_MM_DM_PROBE code=${result.code} httpStatus=${result.httpStatus}`);
  }
  return result;
}
