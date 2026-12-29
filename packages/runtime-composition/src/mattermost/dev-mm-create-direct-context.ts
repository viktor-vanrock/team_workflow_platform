import type { DataSource, EntityManager } from "typeorm";

import type { ConnectorCommand, ExactRevisionRef } from "@awp/platform-core";

import type { DevMmAgentModel } from "../hermes/dev-mm-agent.ts";
import type { DeploymentPolicy } from "../pilot/deployment-config.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { enqueueDevMmCreateCommand } from "./dev-mm-create-command.ts";
import { interpretDevMmCreateConfirmation } from "./dev-mm-create-confirmation-intent.ts";
import { DevMmCreateDraftStore } from "./dev-mm-create-draft-store.ts";
import { createDevMmCreateRuntime } from "./dev-mm-create-runtime.ts";
import { verifyDevMmCreateThreadConfirmation, verifyDevMmCreateThreadPreview } from "./dev-mm-create-thread-confirmation.ts";
import { verifyDevMmDirectConfirmation, verifyDevMmDirectPreview } from "./dev-mm-direct-page.ts";
import { currentDevMmPollCreateAuthority } from "./dev-mm-poll-read-authority.ts";

export function createDevMmCreateDirectContext(input: {
  source: DataSource;
  env: NodeJS.ProcessEnv;
  deployment: DeploymentPolicy;
  connectionId: string;
  identityIssuer?: string;
  profileRef: ExactRevisionRef;
  mappingRef: ExactRevisionRef;
  bindingRef: ExactRevisionRef;
  endpoint: string;
  transport: typeof fetch;
  model: DevMmAgentModel;
  authorId: string;
  principalId: string;
  channelId: string;
  threadRootId?: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
  renew: () => Promise<void>;
  admission: Readonly<{
    persist(manager: EntityManager, command: ConnectorCommand): Promise<void>;
    assertReplay(manager: EntityManager, command: ConnectorCommand): Promise<void>;
  }>;
}) {
  const authorize = async (manager: EntityManager) => {
    const authority = await currentDevMmPollCreateAuthority(manager, input.env, input.authorId, ["INTERNAL"]);
    return authority.state === "ALLOWED" && authority.principalId === input.principalId;
  };
  const store = new DevMmCreateDraftStore(input.source, { workspaceId: devQaWorkspaceId, projectId: devQaProjectId,
    principalId: input.principalId, authorId: input.authorId }, authorize, {
    preview: async (scope, proof) => proof.channelId === input.channelId && (input.threadRootId
      ? await verifyDevMmCreateThreadPreview({ ...proof, rootId: input.threadRootId, fetchPage: input.fetchPage })
      : await verifyDevMmDirectPreview({ ...proof, authorId: scope.authorId, fetchPage: input.fetchPage })),
    confirmation: async (scope, proof) => {
      if (proof.channelId !== input.channelId) return false;
      const params = { ...proof, authorId: scope.authorId, fetchPage: input.fetchPage,
        interpret: async (pair: { preview: string; reply: string }) => await interpretDevMmCreateConfirmation({ ...pair,
          model: input.model, signal: AbortSignal.timeout(23000) }) };
      return input.threadRootId ? await verifyDevMmCreateThreadConfirmation({ ...params, rootId: input.threadRootId })
        : await verifyDevMmDirectConfirmation(params);
    },
  });
  const runtime = createDevMmCreateRuntime({ ...input, providerNamespace: "jira.local" });
  return {
    store,
    runtime,
    enqueue: async (manager: EntityManager, draft: Record<string, unknown>, draftId: string) => {
      await enqueueDevMmCreateCommand({ ...input, manager, draft, draftId });
    },
  };
}
