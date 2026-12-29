import type { DataSource, EntityManager } from "typeorm";

import type { ExactRevisionRef } from "@awp/platform-core";
import { RuntimeConfigurationRepository } from "@awp/platform-persistence-typeorm";

import type { DevMmAgentMessage } from "../hermes/dev-mm-agent.ts";
import {
  type DevMmListFacts,
  type DevMmTaskFacts,
  parseDevMmChatResponse,
  parseDevMmListChatResponse,
} from "../hermes/dev-mm-chat.ts";
import { parseDevMmClassifierResponse } from "../hermes/dev-mm-classifier.ts";
import { type DevMmDirectMessage, parseDevMmDirectMessages, parseDevMmDirectPlan, parseDevMmThreadPlan } from "../hermes/dev-mm-tool-plan.ts";
import { readHermesJson } from "../hermes/service-client.ts";
import { hermesServiceToken } from "../hermes/service-config.ts";
import type { createDevMmLabelledSearch } from "../jira/dev-mm-labelled-search.ts";
import type { DeploymentPolicy } from "../pilot/deployment-config.ts";
import { type OutboundNetworkPolicy, PinnedNetworkTransport } from "../pilot/network-policy.ts";
import type { CorporateVaultConnectorConfiguration } from "../security/corporate-vault-connectors.ts";
import { PublishedVaultSecretAuthorization } from "../security/published-vault-authorization.ts";
import { VaultHttpClient, type VaultWorkloadCredentials } from "../security/vault-http-client.ts";
import { secretAllowedUseHash, VaultSecretResolver } from "../security/vault-secret-resolver.ts";
import { devMattermostEndpoint } from "./dev-mattermost-policy.ts";
import { createDevMmRemoteAgentModel } from "./dev-mm-agent-remote.ts";
import { enqueueDevMmAssignCommand } from "./dev-mm-assign-command.ts";
import { createDevMmAssignContext } from "./dev-mm-assign-context.ts";
import { createDevMmAssignWorkerSupport } from "./dev-mm-assign-worker-support.ts";
import { devMmBindingBrowserOrigin } from "./dev-mm-binding-origin.ts";
import { openDevMmClarificationHttp } from "./dev-mm-clarification-http.ts";
import { isDevMmClarificationActive } from "./dev-mm-clarifications.ts";
import { createDevMmCreateDirectContext } from "./dev-mm-create-direct-context.ts";
import { createDevMmCreateWorkerSupport } from "./dev-mm-create-worker-support.ts";
import { isDevMmDirectChannelActive } from "./dev-mm-direct-authority.ts";
import { devMmHermesChatNetworkPolicy, devMmHermesNetworkPolicy } from "./dev-mm-hermes-policy.ts";
import { DevMmPollAuthorization } from "./dev-mm-poll-authorization.ts";
import { DevMmPollHttp } from "./dev-mm-poll-http.ts";
import { createDevMmPollLoop } from "./dev-mm-poll-loop.ts";
import { devMmClarificationNetworkPolicy, devMmPollNetworkPolicy } from "./dev-mm-poll-policy.ts";

export async function createDevMmPollRuntime(input: {
  source: DataSource;
  env: NodeJS.ProcessEnv;
  config: CorporateVaultConnectorConfiguration;
  vaultNetwork: PinnedNetworkTransport;
  credentials: VaultWorkloadCredentials;
  validUntil: string;
  deployment?: DeploymentPolicy;
  creation?: { connectionId: string; identityIssuer?: string; bindingRef: ExactRevisionRef; profileRef: ExactRevisionRef; mappingRef: ExactRevisionRef;
    endpoint: string; transport: typeof fetch; admission: Parameters<typeof createDevMmCreateDirectContext>[0]["admission"] };
  ca?: string;
  agentSearch?: Parameters<typeof createDevMmLabelledSearch>[0]["search"];
  readAssignee?: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<string | null>;
  readAssigneeIdentity?: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<{ login: string; displayName: string | null } | null>;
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
  const requestPlan = async (payload: { message: string; mode: "TOOLS" } | { message: string; rootMessage: string; history?: string[]; dialogue?: DevMmDirectMessage[]; mode: "THREAD" } | { mode: "DIRECT"; messages: DevMmDirectMessage[] } | { mode: "AGENT"; messages: readonly DevMmAgentMessage[]; skills?: readonly string[] }, signal?: AbortSignal) => {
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
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(23000)]) : AbortSignal.timeout(23000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    return await readHermesJson(response);
  };
  const plan = async (message: string) => {
    const classification = parseDevMmClassifierResponse(await requestPlan({ message, mode: "TOOLS" }));
    return classification.intent === "SEARCH_TASKS" ||
      classification.intent === "LIST_TASKS" ||
      classification.intent === "ASSIGNED_PERSON" ||
      classification.intent === "ASSIGNED_LOGIN" ||
      classification.intent === "ASSIGNED_SELF"
      ? classification
      : classification.intent;
  };
  const openPrivateChannel = async (
    target: { authorId: string; channelId: string },
    active: (manager: EntityManager) => Promise<boolean>,
  ) => {
    const { document: privateDocument, ref: privateRef } = devMmClarificationNetworkPolicy(
      input.validUntil,
    );
    const privateNetwork = new PinnedNetworkTransport(
      { ...privateDocument, ref: privateRef },
      input.ca ? { tls: { ca: input.ca } } : {},
    );
    const assertActive = async () =>
      await input.source.transaction(async (manager) => {
        const published = await new RuntimeConfigurationRepository().current(
          manager,
          mapping.use,
          privateRef,
          "NETWORK_POLICY",
        );
        return (
          published.projectIds.length === 1 &&
          published.projectIds[0] === mapping.use.projectId &&
          published.validUntil === input.validUntil &&
          (await active(manager))
        );
      });
    const privateFetch = async (method: "GET" | "POST", path: string, body?: unknown) => {
      const signal = AbortSignal.timeout(10_000);
      const lease = await resolver.resolve(
        mapping.secretRef,
        secretAllowedUseHash(mapping),
        signal,
      );
      if (!(await assertActive())) throw new Error("DEV_MM_CLARIFICATION_ACCESS_DENIED");
      return await lease.withMaterial(new Date(), (bytes) => {
        const token = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (!token || /[\p{Cc} ]/u.test(token)) throw new Error("DEV_MM_POLL_SECRET_INVALID");
        return privateNetwork.fetch(`${devMattermostEndpoint().origin}${path}`, {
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
    return await openDevMmClarificationHttp({
      authorization,
      ...target,
      assertActive,
      get: async (path) => await privateFetch("GET", path),
      post: async (path, body) => await privateFetch("POST", path, body),
    });
  };
  const openClarification = async (target: {
    authorId: string;
    principalId: string;
    clarificationId: string;
    channelId: string;
    promptPostId: string;
  }) => await openPrivateChannel(target, async (manager) =>
    await isDevMmClarificationActive(manager, input.env, target));
  const openDirect = async (target: { authorId: string; principalId: string; channelId: string }) =>
    await openPrivateChannel(target, async (manager) =>
      await isDevMmDirectChannelActive(manager, input.env, target));
  const chat = async (message: string, task?: DevMmTaskFacts, list?: DevMmListFacts) => {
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
      body: JSON.stringify({ message, ...(task ? { task } : {}), ...(list ? { list } : {}) }),
    });
    const result = await readHermesJson(response);
    return list ? parseDevMmListChatResponse(result, list) : parseDevMmChatResponse(result);
  };
  if (input.creation && (!input.deployment || input.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED !== "true" ||
    input.env.AWP_DEV_HERMES_MM_AGENT_ENABLED !== "true")) throw new Error("DEV_MM_CREATE_RUNTIME_CONFIG_INVALID");
  if (input.env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED === "true" && (!input.creation || !input.deployment ||
    input.env.AWP_DEV_HERMES_MM_CHAT_ENABLED !== "true"))
    throw new Error("DEV_MM_ASSIGN_RUNTIME_CONFIG_INVALID");
  const createSupport = input.creation && input.deployment ? createDevMmCreateWorkerSupport({
    source: input.source, env: input.env, deployment: input.deployment, ...input.creation,
    providerNamespace: "jira.local", model: createDevMmRemoteAgentModel({ request: requestPlan }), open: openDirect,
    fetchPublicPage: async (page, perPage) => await new DevMmPollHttp(authorization, async (path) => await fetch("GET", path)).page(page, perPage),
  }) : undefined;
  const assignSupport = input.env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED === "true" && input.creation && input.deployment
    ? createDevMmAssignWorkerSupport({
        source: input.source, env: input.env, deployment: input.deployment, ...input.creation,
        fetchPage: async (page, perPage) => await new DevMmPollHttp(authorization, async (path) => await fetch("GET", path)).page(page, perPage),
      })
    : undefined;
  const loop = createDevMmPollLoop({
    source: input.source,
    env: input.env,
    ...(input.readAssignee ? { readAssignee: input.readAssignee } : {}),
    ...(input.readAssigneeIdentity ? { readAssigneeIdentity: input.readAssigneeIdentity } : {}),
    ...(input.readTask ? { readTask: input.readTask } : {}),
    authorization,
    ...(input.creation ? { deliverCreateResults: true } : {}),
    ...(assignSupport ? { deliverAssignResults: true } : {}),
    ...(assignSupport && input.creation && input.deployment ? { assignContext: (context) => {
      const creation = input.creation!;
      return createDevMmAssignContext({
        source: input.source, env: input.env, deployment: input.deployment!, ...creation, ...context,
        model: createDevMmRemoteAgentModel({ request: requestPlan }),
        enqueue: async (manager, snapshot, draftId) => {
          await enqueueDevMmAssignCommand({ source: input.source, manager, env: input.env,
            authorId: context.authorId, principalId: context.principalId, draftId, snapshot,
            bindingRef: creation.bindingRef, profileRef: creation.profileRef, mappingRef: creation.mappingRef,
            admission: creation.admission });
        },
      });
    } } : {}),
    openClarification,
    openDirect,
    get: async (path) => await fetch("GET", path),
    post: async (path, body) => await fetch("POST", path, body),
    ...(input.env.AWP_ENVIRONMENT === "NON_PROD" &&
      input.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
      input.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED === "true" &&
      input.env.AWP_DEV_HERMES_MM_AGENT_ENABLED === "true"
      ? { agentModel: createDevMmRemoteAgentModel({ request: requestPlan }),
          ...(input.agentSearch ? { agentSearch: input.agentSearch } : {}) }
      : {}),
    ...(input.creation && input.deployment ? { createContext: (context) => createDevMmCreateDirectContext({
      source: input.source, env: input.env, deployment: input.deployment!, ...input.creation!, ...context,
      model: createDevMmRemoteAgentModel({ request: requestPlan }),
    }) } : {}),
    classify: plan,
    planThread: async (rootMessage, message, history, dialogue = []) => parseDevMmThreadPlan(await requestPlan({ rootMessage, message, ...(history.length ? { history } : {}), ...(dialogue.length ? { dialogue } : {}), mode: "THREAD" }), [message, ...history, ...dialogue.map((entry) => entry.message)]),
    planDirect: async (history) => {
      const messages = parseDevMmDirectMessages(history);
      return parseDevMmDirectPlan(await requestPlan({ mode: "DIRECT", messages }), messages);
    },
    toolPlan: true,
    chat,
    ...(bindingOrigin ? { bindingOrigin } : {}),
  });
  return { ...loop, createSupport, assignSupport };
}
