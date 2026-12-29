import type { DevMmAssignSnapshot } from "./dev-mm-assign-draft-store.ts";

export async function executeDevMmAssignEffect(input: {
  id: string;
  claim: (id: string) => Promise<DevMmAssignSnapshot | null>;
  finish: (id: string, state: "NOT_SENT" | "AMBIGUOUS" | "APPLIED") => Promise<boolean>;
  revalidate: (snapshot: DevMmAssignSnapshot) => Promise<boolean>;
  assign: (request: {
    issueKey: string;
    login: string;
  }) => Promise<"ACCEPTED" | "REJECTED" | "AMBIGUOUS">;
  verify: (request: { issueKey: string; login: string }) => Promise<boolean>;
}): Promise<"NOT_CLAIMED" | "NOT_SENT" | "AMBIGUOUS" | "APPLIED"> {
  const snapshot = await input.claim(input.id);
  if (!snapshot) return "NOT_CLAIMED";
  let state: "NOT_SENT" | "AMBIGUOUS" | "APPLIED" = "NOT_SENT";
  let sending = false;
  try {
    if (await input.revalidate(snapshot)) {
      sending = true;
      const request = { issueKey: snapshot.issueKey, login: snapshot.nextAssignee };
      const result = await input.assign(request);
      state = result === "REJECTED" ? "NOT_SENT" : "AMBIGUOUS";
      if (result === "ACCEPTED" && (await input.verify(request))) state = "APPLIED";
    }
  } catch {
    state = sending ? "AMBIGUOUS" : "NOT_SENT";
  }
  if (!(await input.finish(input.id, state))) throw new Error("DEV_MM_ASSIGN_FINALIZATION_FAILED");
  return state;
}
