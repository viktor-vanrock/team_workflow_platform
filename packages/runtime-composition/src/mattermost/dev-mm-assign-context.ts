import type { DataSource, EntityManager } from "typeorm";

import type { ExactRevisionRef } from "@awp/platform-core";

import type { DevMmAgentMessage, DevMmAgentModel } from "../hermes/dev-mm-agent.ts";
import type { DeploymentPolicy } from "../pilot/deployment-config.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import {
  createDevMmAssignConfirmationVerifier,
  processDevMmAssignConfirmation,
} from "./dev-mm-assign-confirmation.ts";
import { DevMmAssignDraftStore,type DevMmAssignSnapshot } from "./dev-mm-assign-draft-store.ts";
import { readDevMmAssignIntent } from "./dev-mm-assign-intent.ts";
import { prepareDevMmAssignPresentation } from "./dev-mm-assign-presentation.ts";
import { createDevMmAssignRuntime } from "./dev-mm-assign-runtime.ts";

export function createDevMmAssignContext(input: {
  source: DataSource;
  env: NodeJS.ProcessEnv;
  deployment: DeploymentPolicy;
  authorId: string;
  principalId: string;
  connectionId: string;
  identityIssuer?: string;
  profileRef: ExactRevisionRef;
  mappingRef: ExactRevisionRef;
  endpoint: string;
  transport: typeof fetch;
  renew: () => Promise<void>;
  channelId: string;
  rootId: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
  model: DevMmAgentModel;
  enqueue: (
    manager: EntityManager,
    snapshot: DevMmAssignSnapshot,
    draftId: string,
  ) => Promise<void>;
}) {
  const runtime = createDevMmAssignRuntime(input);
  const store = new DevMmAssignDraftStore(
    input.source,
    {
      workspaceId: devQaWorkspaceId,
      projectId: devQaProjectId,
      principalId: input.principalId,
      authorId: input.authorId,
      channelId: input.channelId,
      rootId: input.rootId,
    },
    runtime.authorizeIn,
    createDevMmAssignConfirmationVerifier(input),
  );
  return {
    store,
    runtime,
    confirm: async (postId: string) =>
      await processDevMmAssignConfirmation({ ...input, postId, store }),
    prepare: async (request: {
      messages: readonly DevMmAgentMessage[];
      sourcePostId: string;
      expiresAt: Date;
    }) => {
      const intent = await readDevMmAssignIntent({
        messages: request.messages,
        model: input.model,
      });
      if (!intent) return { state: "NO_INTENT" as const };
      const result = await runtime.prepare(intent);
      if (result.state !== "READY") return result;
      const presentation = await prepareDevMmAssignPresentation({
        ...request,
        snapshot: result.snapshot,
        channelId: input.channelId,
        store,
        revalidate: runtime.revalidate,
      });
      return { state: "PREVIEW" as const, presentation };
    },
  };
}
