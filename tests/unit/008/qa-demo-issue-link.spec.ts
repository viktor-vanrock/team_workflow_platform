import "../../../apps/api/node_modules/reflect-metadata/Reflect.js";

import { afterEach, describe, expect, it, vi } from "vitest";

import { QaSessionGuard } from "../../../apps/api/src/extensions/qa-api-authorization.ts";
import { QaPackController } from "../../../apps/api/src/extensions/qa-pack.controller.ts";

const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const valid = "https://tasks.sberdevices.ru/browse/RNDB2C-1";
afterEach(() => vi.unstubAllEnvs());

describe("dev QA issue link", () => {
  it.each([
    ["NON_PROD", "dev", valid, valid],
    ["PROD", "dev", valid, undefined],
    ["NON_PROD", "prod", valid, undefined],
    ["NON_PROD", "dev", "https://attacker.example/browse/RNDB2C-1", undefined],
  ])("exposes only the approved link (%s, %s)", async (environment, superadmin, stored, expected) => {
    vi.stubEnv("AWP_ENVIRONMENT", environment);
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", superadmin);
    let commandState = "CONFIRMED";
    const query = vi.fn(async (sql: string) => sql.includes("SELECT p.external_web_url")
      ? [{ external_web_url: stored }]
      : [{ state: "CONFIRMED", work_type_key: "qa.validation", work_item_id: "work", command_id: "command", command_state: commandState }]);
    const request = { headers: {}, method: "GET" };
    await new QaSessionGuard({ authenticate: async () => async (input) => ({
      actor: { kind: "HUMAN" as const, principalId: "human", issuer: "issuer", subject: "subject" },
      scope: input.scope,
      classificationCeiling: "INTERNAL" as const,
      basis: { kind: "PROJECT" as const, policyVersion: "current", membershipRef: { id: "m", version: 1 }, roleAssignmentRefs: [{ id: "r", version: 1 }], entitlementRefs: [{ id: "e", version: 1 }], skillContext: "NOT_APPLICABLE" as const },
    }) }).canActivate({ switchToHttp: () => ({ getRequest: () => request }) } as never);
    const controller = new QaPackController({ query } as never, {} as never, "DURABLE_WORKER", {} as never);
    const result = await controller.status(request, workspaceId, projectId, "draft");
    expect(result.external_web_url).toBe(expected);
    expect(query).toHaveBeenCalledTimes(environment === "NON_PROD" && superadmin === "dev" ? 2 : 1);
    if (environment === "NON_PROD" && superadmin === "dev" && stored !== valid) {
      commandState = "QUEUED";
      expect(await controller.status(request, workspaceId, projectId, "draft")).toMatchObject({ jira_command_incomplete: true });
    }
  });
});
