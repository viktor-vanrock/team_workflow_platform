import "../../../apps/api/node_modules/reflect-metadata/Reflect.js";

import { describe, expect, it, vi } from "vitest";

import { CorporateProviderErrorFilter } from "../../../apps/api/src/extensions/corporate-provider-error.filter.ts";
import { CorporateProviderNotConfiguredError } from "../../../packages/runtime-composition/src/pilot/connector-factories.ts";

describe("corporate provider error filter", () => {
  it("returns a bounded conflict without provider credentials", () => {
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const host = { switchToHttp: () => ({ getResponse: () => ({ status }) }) };
    new CorporateProviderErrorFilter().catch(new CorporateProviderNotConfiguredError("JIRA"), host as never);
    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({ code: "QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED" });
  });
});
