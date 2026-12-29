import { devMmCreateProposalDefinition } from "../hermes/dev-mm-create-skills.ts";
import { prepareDevMmCreateDraft } from "./dev-mm-create-prepare.ts";
import { revalidateDevMmCreateDraft } from "./dev-mm-create-revalidate.ts";

type Dependencies = Omit<Parameters<typeof prepareDevMmCreateDraft>[0], "summary" | "description" | "priorityId" | "assigneeQuery">;

export function createDevMmCreateProposalSkill(dependencies: Dependencies) {
  let proposal: Record<string, unknown> | null = null;
  return {
    skill: {
      ...devMmCreateProposalDefinition,
      execute: async (args: unknown) => {
        if (proposal) throw new Error("DEV_MM_CREATE_PROPOSAL_ALREADY_PREPARED");
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("DEV_MM_CREATE_SKILL_INPUT_INVALID");
        const request = args as Record<string, unknown>;
        if (Object.keys(request).sort().join(",") !== "assigneeQuery,description,summary" ||
          typeof request.summary !== "string" || typeof request.description !== "string" ||
          (request.assigneeQuery !== null && typeof request.assigneeQuery !== "string"))
          throw new Error("DEV_MM_CREATE_SKILL_INPUT_INVALID");
        const result = await prepareDevMmCreateDraft({ ...dependencies, summary: request.summary,
          description: request.description, priorityId: null, assigneeQuery: request.assigneeQuery });
        if (result.state !== "READY") return result;
        proposal = structuredClone(result.draft);
        return { state: "PREVIEW_REQUIRED", assigneeState: result.draft.assigneeState };
      },
    },
    proposal: () => proposal === null ? null : structuredClone(proposal),
    revalidate: async () => proposal === null || await revalidateDevMmCreateDraft(proposal, dependencies),
  };
}
