import { randomUUID } from "node:crypto";

import { type ArgumentsHost, Catch, ConflictException, type ExceptionFilter } from "@nestjs/common";

import { ProblemDetailsFilter } from "@awp/platform-runtime-nest";
import {
  CorporateProviderNotConfiguredError,
  qaApiWithoutProvidersDev,
} from "@awp/runtime-composition";

const codes = new Set([
  "QA_JIRA_VALIDATION_EVIDENCE_PENDING",
  "QA_DRAFT_DEFINITION_OUTDATED",
  "QA_DRAFT_CREATE_IDENTITY_CONFLICT",
  "IDEMPOTENCY_KEY_CONFLICT",
  "QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED",
]);

@Catch(ConflictException, CorporateProviderNotConfiguredError)
export class QaConfirmationConflictFilter implements ExceptionFilter {
  catch(
    exception: ConflictException | CorporateProviderNotConfiguredError,
    host: ArgumentsHost,
  ): void {
    if (
      exception instanceof CorporateProviderNotConfiguredError &&
      !qaApiWithoutProvidersDev({ component: "api", env: process.env })
    ) {
      new ProblemDetailsFilter().catch(exception, host);
      return;
    }
    const request = host.switchToHttp().getRequest<{ correlationId?: string }>();
    const correlationId = /^[0-9a-f-]{16,64}$/iu.test(request.correlationId ?? "")
      ? request.correlationId!
      : randomUUID();
    const details =
      exception instanceof ConflictException ? exception.getResponse() : exception.message;
    const body = typeof details === "string" ? undefined : (details as Record<string, unknown>);
    const candidate = typeof details === "string" ? details : (body?.code ?? body?.message);
    const code = typeof candidate === "string" && codes.has(candidate) ? candidate : "HTTP_409";
    console.log(`QA_CONFIRM_REJECTED code=${code} correlationId=${correlationId}`);
    const response = host.switchToHttp().getResponse<{
      setHeader(name: string, value: string): void;
      status(code: number): { type(value: string): { json(body: unknown): void } };
    }>();
    response.setHeader("Cache-Control", "private, no-store");
    response.status(409).type("application/problem+json").json({
      type: "urn:awp:problem:http-409",
      title: "Conflict",
      status: 409,
      code,
      correlationId,
    });
  }
}
