export async function dispatchDevMmCreate(input: {
  draftId: string;
  store: {
    claim: (draftId: string) => Promise<Record<string, unknown> | null>;
    finish: (draftId: string, result: { state: "NOT_SENT" } | { state: "AMBIGUOUS"; issueKey?: string } | { state: "CREATED"; issueKey: string }) => Promise<boolean>;
  };
  revalidate: (draft: Record<string, unknown>) => Promise<boolean>;
  create: (draft: Record<string, unknown>) => Promise<{ issueKey: string }>;
  verify: (draft: Record<string, unknown>, issueKey: string) => Promise<boolean>;
}): Promise<{ state: "NOT_CLAIMED" | "NOT_SENT" | "AMBIGUOUS" } | { state: "CREATED"; issueKey: string }> {
  const draft = await input.store.claim(input.draftId);
  if (!draft) return { state: "NOT_CLAIMED" };
  let valid: boolean;
  try {
    valid = await input.revalidate(draft);
  } catch {
    valid = false;
  }
  if (!valid) {
    if (!(await input.store.finish(input.draftId, { state: "NOT_SENT" })))
      throw new Error("DEV_MM_CREATE_RESULT_NOT_RECORDED");
    return { state: "NOT_SENT" };
  }
  let issueKey: string;
  try {
    const result = await input.create(draft);
    if (!result || typeof result.issueKey !== "string" ||
      !/^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/u.test(result.issueKey))
      throw new Error("DEV_MM_CREATE_RESULT_INVALID");
    issueKey = result.issueKey;
  } catch {
    if (!(await input.store.finish(input.draftId, { state: "AMBIGUOUS" })))
      throw new Error("DEV_MM_CREATE_RESULT_NOT_RECORDED");
    return { state: "AMBIGUOUS" };
  }
  let verified: boolean;
  try {
    verified = await input.verify(draft, issueKey);
  } catch {
    verified = false;
  }
  if (!verified) {
    if (!(await input.store.finish(input.draftId, { state: "AMBIGUOUS", issueKey })))
      throw new Error("DEV_MM_CREATE_RESULT_NOT_RECORDED");
    return { state: "AMBIGUOUS" };
  }
  if (!(await input.store.finish(input.draftId, { state: "CREATED", issueKey })))
    throw new Error("DEV_MM_CREATE_RESULT_NOT_RECORDED");
  return { state: "CREATED", issueKey };
}
