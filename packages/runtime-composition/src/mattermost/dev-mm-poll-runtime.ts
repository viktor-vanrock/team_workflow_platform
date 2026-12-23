import type { DataSource } from "typeorm";

import { RuntimeConfigurationRepository } from "@awp/platform-persistence-typeorm";

import { type DevMmTaskFacts, parseDevMmChatResponse } from "../hermes/dev-mm-chat.ts";
import { parseDevMmClassifierResponse } from "../hermes/dev-mm-classifier.ts";
import { readHermesJson } from "../hermes/service-client.ts";
import { hermesServiceToken } from "../hermes/service-config.ts";
import type { DeploymentPolicy } from "../pilot/deployment-config.ts";
import { type OutboundNetworkPolicy, PinnedNetworkTransport } from "../pilot/network-policy.ts";
import type { CorporateVaultConnectorConfiguration } from "../security/corporate-vault-connectors.ts";
import { PublishedVaultSecretAuthorization } from "../security/published-vault-authorization.ts";
import { VaultHttpClient, type VaultWorkloadCredentials } from "../security/vault-http-client.ts";
import { secretAllowedUseHash, VaultSecretResolver } from "../security/vault-secret-resolver.ts";
import { devMattermostEndpoint } from "./dev-mattermost-policy.ts";
import { devMmBindingBrowserOrigin } from "./dev-mm-binding-origin.ts";
import { devMmHermesChatNetworkPolicy, devMmHermesNetworkPolicy } from "./dev-mm-hermes-policy.ts";
import { DevMmPollAuthorization } from "./dev-mm-poll-authorization.ts";
import { createDevMmPollLoop } from "./dev-mm-poll-loop.ts";
import { devMmPollNetworkPolicy } from "./dev-mm-poll-policy.ts";

export async function createDevMmPollRuntime(input: {
  source: DataSource;
  env: NodeJS.ProcessEnv;
  config: CorporateVaultConnectorConfiguration;
  vaultNetwork: PinnedNetworkTransport;
  credentials: VaultWorkloadCredentials;
  validUntil: string;
  deployment?: DeploymentPolicy;
  ca?: string;
  readAssignee?: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<string | null>;
  readTask?: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<DevMmTaskFacts>;
}) {
  const entries = input.config.connectors.filter(
    ({ grant }) => grant.binding.provider === "MATTERMOST",
  );
  if (entries.length !== 1 || entries[0]!.credentials.length !== 1)
    throw new Error("DEV_MM_POLL_MAPPING_MISSING");
  const credential = entries[0]!.credentials[0]!;
  const mapping = credential.credential.mapping;
  const authorization = new DevMmPollAuthorization(input.env, "worker", mapping);
  if (input.env.AWP_DEV_HERMES_MM_BINDING_ENABLED === "true" && !input.deployment)
    throw new Error("DEV_MM_BINDING_ORIGIN_DENIED");
  const bindingOrigin =
    input.deployment && input.env.AWP_DEV_HERMES_MM_BINDING_ENABLED === "true"
      ? devMmBindingBrowserOrigin(input.env, "worker", input.deployment)
      : undefined;
  const { document, ref } = devMmPollNetworkPolicy(input.validUntil);
  const verifyPolicy = async () => {
    const published = await input.source.transaction(
      "REPEATABLE READ",
      async (manager) =>
        await new RuntimeConfigurationRepository().current(
          manager,
          mapping.use,
          ref,
          "NETWORK_POLICY",
        ),
    );
    if (
      published.projectIds.length !== 1 ||
      published.projectIds[0] !== mapping.use.projectId ||
      published.validUntil !== input.validUntil
    )
      throw new Error("DEV_MM_POLL_POLICY_MISSING");
  };
  try {
    await verifyPolicy();
  } catch {
    throw new Error("DEV_MM_POLL_POLICY_MISSING");
  }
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
  const fetch = async (method: "GET" | "POST", path: string, body?: unknown) => {
    await verifyPolicy();
    const signal = AbortSignal.timeout(10_000);
    const lease = await resolver.resolve(mapping.secretRef, secretAllowedUseHash(mapping), signal);
    return await lease.withMaterial(new Date(), (bytes) => {
      const token = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (!token || /[\p{Cc} ]/u.test(token)) throw new Error("DEV_MM_POLL_SECRET_INVALID");
      return network.fetch(`${devMattermostEndpoint().origin}${path}`, {
        method,
        signal,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
      });
    });
  };
  const classify = async (message: string) => {
    const { document, ref } = devMmHermesNetworkPolicy(input.validUntil);
    const publication = await input.source.transaction(
      "REPEATABLE READ",
      async (manager) =>
        await new RuntimeConfigurationRepository().current(
          manager,
          mapping.use,
          ref,
          "NETWORK_POLICY",
        ),
    );
    if (
      publication.projectIds.length !== 1 ||
      publication.projectIds[0] !== mapping.use.projectId ||
      publication.validUntil !== input.validUntil
    )
      throw new Error("DEV_MM_HERMES_POLICY_MISSING");
    const transport = new PinnedNetworkTransport({ ...document, ref }, { devHermesEnv: input.env });
    const token = hermesServiceToken(input.env);
    const response = await transport.fetch("http://hermes:3020/v1/dev/mm-classify", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(23000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ message }),
    });
    const classification = parseDevMmClassifierResponse(await readHermesJson(response));
    return classification.intent === "SEARCH_TASKS" ? classification : classification.intent;
  };
  const chat = async (message: string, task?: DevMmTaskFacts) => {
    const { document, ref } = devMmHermesChatNetworkPolicy(input.validUntil);
    const publication = await input.source.transaction(
      "REPEATABLE READ",
      async (manager) =>
        await new RuntimeConfigurationRepository().current(
          manager,
          mapping.use,
          ref,
          "NETWORK_POLICY",
        ),
    );
    if (
      publication.projectIds.length !== 1 ||
      publication.projectIds[0] !== mapping.use.projectId ||
      publication.validUntil !== input.validUntil
    )
      throw new Error("DEV_MM_HERMES_POLICY_MISSING");
    const transport = new PinnedNetworkTransport({ ...document, ref }, { devHermesEnv: input.env });
    const token = hermesServiceToken(input.env);
    const response = await transport.fetch("http://hermes:3020/v1/dev/mm-chat", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(23000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ message, ...(task ? { task } : {}) }),
    });
    return parseDevMmChatResponse(await readHermesJson(response));
  };
  return createDevMmPollLoop({
    source: input.source,
    env: input.env,
    ...(input.readAssignee ? { readAssignee: input.readAssignee } : {}),
    ...(input.readTask ? { readTask: input.readTask } : {}),
    authorization,
    get: async (path) => await fetch("GET", path),
    post: async (path, body) => await fetch("POST", path, body),
    classify,
    chat,
    ...(bindingOrigin ? { bindingOrigin } : {}),
  });
}
