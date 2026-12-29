import { expect, it, vi } from "vitest";

import { createDevMmCreateReadSkills } from "../../../packages/runtime-composition/src/hermes/dev-mm-create-skills.ts";

function fixture() {
  const authorize = vi.fn().mockResolvedValue(true);
  const options = vi.fn().mockResolvedValue({ projectKey: "TEST", priorities: [{ id: "7", name: "Новый" }] });
  const findAssignees = vi.fn().mockResolvedValue({ state: "OK", candidates: [] });
  const skills = createDevMmCreateReadSkills({ authorize, options, findAssignees });
  return { authorize, options, findAssignees, optionsSkill: skills[0]!, assigneeSkill: skills[1]! };
}

it("returns dynamically supplied creation options, checking authority before and after", async () => {
  const { authorize, optionsSkill } = fixture();
  await expect(optionsSkill.execute({})).resolves.toEqual({ projectKey: "TEST", priorities: [{ id: "7", name: "Новый" }] });
  expect(authorize).toHaveBeenCalledTimes(2);
});

it("denies options when authorization changes during the read", async () => {
  const { authorize, optionsSkill } = fixture();
  authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(optionsSkill.execute({})).rejects.toThrow("DEV_MM_CREATE_ACCESS_DENIED");
});

it("does not allow model arguments to replace the configured target", async () => {
  const { options, optionsSkill } = fixture();
  await expect(optionsSkill.execute({ projectKey: "OTHER" })).rejects.toThrow("DEV_MM_CREATE_SKILL_INPUT_INVALID");
  expect(options).not.toHaveBeenCalled();
});

it("passes a user query to AWP lookup, without treating an empty result as an error", async () => {
  const { findAssignees, assigneeSkill } = fixture();
  await expect(assigneeSkill.execute({ query: " Иван " })).resolves.toEqual({ state: "OK", candidates: [] });
  expect(findAssignees).toHaveBeenCalledWith("Иван");
});

it("rejects invalid lookup arguments and revoked access", async () => {
  const { findAssignees, authorize, assigneeSkill } = fixture();
  await expect(assigneeSkill.execute({ query: "И", extra: true })).rejects.toThrow("DEV_MM_CREATE_SKILL_INPUT_INVALID");
  expect(findAssignees).not.toHaveBeenCalled();
  authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(assigneeSkill.execute({ query: "Иван" })).rejects.toThrow("DEV_MM_CREATE_ACCESS_DENIED");
});
