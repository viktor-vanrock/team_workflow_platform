import { describe, expect, it, vi } from "vitest";

import { publishDevQaPolicies } from "../../../tools/deploy/dev-qa-policy-bootstrap.mts";

describe("demo QA policy bootstrap", () => {
  it.each([
    { AWP_ENVIRONMENT: "PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" },
    { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "prod" },
    {},
  ])("rejects outside both dev flags before any database transaction", async (env) => {
    const transaction = vi.fn();
    await expect(publishDevQaPolicies({ transaction } as never, env)).rejects.toThrow("DEV_QA_POLICY_ENVIRONMENT_DENIED");
    expect(transaction).not.toHaveBeenCalled();
  });
});
