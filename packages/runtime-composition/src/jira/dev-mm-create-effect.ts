import { JiraRequestCreateService, type RequestCreatePort } from "@awp/connector-jira";

export function createDevMmJiraEffect(input: {
  draftId: string;
  effectIdempotencyKey: string;
  port: RequestCreatePort & { assertScope: NonNullable<RequestCreatePort["assertScope"]> };
  revalidate: (draft: Record<string, unknown>) => Promise<boolean>;
  admit: () => Promise<void>;
}) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.draftId) ||
    typeof input.effectIdempotencyKey !== "string" || !input.effectIdempotencyKey ||
    input.effectIdempotencyKey.length > 255 || /\p{Cc}/u.test(input.effectIdempotencyKey) ||
    !input.port || typeof input.port.assertScope !== "function") throw new Error("DEV_MM_CREATE_EFFECT_CONFIG_INVALID");
  return async (draft: Record<string, unknown>) => {
    const snapshot = structuredClone(draft);
    if (!snapshot.fields || typeof snapshot.fields !== "object" || Array.isArray(snapshot.fields) ||
      !(await input.revalidate(snapshot))) throw new Error("DEV_MM_CREATE_DRAFT_STALE");
    const fields = Object.fromEntries(Object.entries(snapshot.fields).filter(([key]) => key !== "project" && key !== "issuetype"));
    const port: RequestCreatePort = {
      lookup: async (marker, sourceDraftId) => await input.port.lookup(marker, sourceDraftId),
      create: async (request) => {
        if (!(await input.revalidate(snapshot))) throw new Error("DEV_MM_CREATE_DRAFT_STALE");
        await input.admit();
        return await input.port.create(request);
      },
      assertScope: async (id, sourceDraftId) => await input.port.assertScope(id, sourceDraftId),
      observe: async (id) => await input.port.observe(id),
    };
    const outcome = await new JiraRequestCreateService(port).execute({ effectMarker: input.effectIdempotencyKey,
      sourceDraftId: input.draftId, fields, subEffects: [] });
    if (outcome.status !== "CONFIRMED") throw new Error("DEV_MM_CREATE_EFFECT_AMBIGUOUS");
    const issueKey = outcome.observation.externalDisplayKey;
    if (typeof snapshot.projectKey !== "string" || !/^[A-Z][A-Z0-9_]{0,31}$/u.test(snapshot.projectKey) ||
      !new RegExp(`^${snapshot.projectKey}-[1-9][0-9]{0,15}$`, "u").test(issueKey))
      throw new Error("DEV_MM_CREATE_EFFECT_OBSERVATION_INVALID");
    return { issueKey };
  };
}
