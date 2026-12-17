import { createRequire } from "node:module";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { QaConfirmationConflictFilter } from "../../../apps/api/src/extensions/qa-confirmation-conflict.filter.ts";
import { QaPackController } from "../../../apps/api/src/extensions/qa-pack.controller.ts";
import { CorporateProviderNotConfiguredError } from "../../../packages/runtime-composition/src/pilot/connector-factories.ts";

const { ConflictException } = createRequire(resolve("apps/api/package.json"))(
  "@nestjs/common",
) as typeof import("../../../apps/api/node_modules/@nestjs/common/index.js");

describe("QA confirmation conflict filter", () => {
  it("safely handles the corporate provider 409 only when its global filter is enabled", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const response = {
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ correlationId: "83c76017-8e71-442d-912c-4b29104e1341" }),
        getResponse: () => response,
      }),
    };
    try {
      vi.stubEnv("AWP_QA_WITHOUT_PROVIDERS_DEV", "true");
      vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
      new QaConfirmationConflictFilter().catch(
        new CorporateProviderNotConfiguredError("JIRA"),
        host as never,
      );
      expect(response.status).toHaveBeenLastCalledWith(409);
      expect(response.json).toHaveBeenLastCalledWith(
        expect.objectContaining({ code: "QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED" }),
      );
      expect(log).toHaveBeenCalledOnce();
      vi.stubEnv("AWP_QA_WITHOUT_PROVIDERS_DEV", "false");
      new QaConfirmationConflictFilter().catch(
        new CorporateProviderNotConfiguredError("JIRA"),
        host as never,
      );
      expect(response.status).toHaveBeenLastCalledWith(500);
      expect(log).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      log.mockRestore();
    }
  });
  it("is installed only on the confirmation handler", () => {
    const confirmation = Object.getOwnPropertyDescriptor(
      QaPackController.prototype,
      "confirmDraft",
    )!.value as object;
    const creation = Object.getOwnPropertyDescriptor(QaPackController.prototype, "createDraft")!
      .value as object;
    expect(Reflect.getMetadata("__exceptionFilters__", confirmation)).toContain(
      QaConfirmationConflictFilter,
    );
    expect(Reflect.getMetadata("__exceptionFilters__", creation)).toBeUndefined();
  });
  it.each([
    [
      new ConflictException({ code: "QA_JIRA_VALIDATION_EVIDENCE_PENDING", secret: "hidden" }),
      "QA_JIRA_VALIDATION_EVIDENCE_PENDING",
    ],
    [
      new ConflictException("QA_DRAFT_CREATE_IDENTITY_CONFLICT"),
      "QA_DRAFT_CREATE_IDENTITY_CONFLICT",
    ],
    [new ConflictException("IDEMPOTENCY_KEY_CONFLICT"), "IDEMPOTENCY_KEY_CONFLICT"],
    [new ConflictException("QA_DRAFT_DEFINITION_OUTDATED"), "QA_DRAFT_DEFINITION_OUTDATED"],
    [
      new ConflictException("QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED"),
      "QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED",
    ],
    [new ConflictException("private-value"), "HTTP_409"],
  ])("returns and logs only the safe code", (exception, code) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const json = vi.fn();
      const response = {
        setHeader: vi.fn(),
        status: vi.fn().mockReturnThis(),
        type: vi.fn().mockReturnThis(),
        json,
      };
      const request = { correlationId: "83c76017-8e71-442d-912c-4b29104e1341" };
      const host = {
        switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
      };
      new QaConfirmationConflictFilter().catch(exception, host as never);
      expect(response.status).toHaveBeenCalledWith(409);
      expect(json.mock.calls[0]![0]).toMatchObject({
        status: 409,
        code,
        correlationId: request.correlationId,
      });
      expect(log.mock.calls).toEqual([
        [`QA_CONFIRM_REJECTED code=${code} correlationId=${request.correlationId}`],
      ]);
      expect(JSON.stringify([json.mock.calls, log.mock.calls])).not.toContain("private-value");
      expect(JSON.stringify([json.mock.calls, log.mock.calls])).not.toContain("hidden");
    } finally {
      log.mockRestore();
    }
  });
});
