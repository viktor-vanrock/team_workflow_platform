import { Body, Controller, Header, HttpCode, Inject, NotFoundException, Post, Req } from "@nestjs/common";
import type { DataSource } from "typeorm";

import { type CorporateSessionRequest, CorporateSessionService } from "@awp/platform-runtime-nest";
import { consumeDevMmBindingChallenge, revokeDevMmBinding } from "@awp/runtime-composition";

import { QA_DATA_SOURCE } from "../extensions/qa-api-authorization.ts";

@Controller("api/v1/dev/mm-binding")
export class DevMmBindingController {
  constructor(
    @Inject(QA_DATA_SOURCE) private readonly source: DataSource,
    @Inject("WORKSPACE_SESSIONS") private readonly sessions: CorporateSessionService,
  ) {}

  private enabled(): void {
    if (
      process.env.AWP_ENVIRONMENT !== "NON_PROD" ||
      process.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
      process.env.AWP_DEV_MATTERMOST_ENABLED !== "true" ||
      process.env.AWP_DEV_HERMES_MM_POLLING_ENABLED !== "true" ||
      process.env.AWP_DEV_HERMES_MM_BINDING_ENABLED !== "true"
    )
      throw new NotFoundException();
  }

  @Post("consume")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async consume(@Req() request: CorporateSessionRequest, @Body() body: unknown) {
    this.enabled();
    if (!body || typeof body !== "object" || Array.isArray(body)) return { status: "INVALID" };
    const input = body as Record<string, unknown>;
    if (
      Object.keys(input).length !== 2 ||
      typeof input.token !== "string" ||
      typeof input.code !== "string"
    )
      return { status: "INVALID" };
    const session = await this.sessions.interactionSession(request);
    const result = await consumeDevMmBindingChallenge(
      this.source,
      process.env,
      session.principalId,
      input.token,
      input.code,
    );
    return { status: result === "OK" ? "OK" : "INVALID" };
  }

  @Post("revoke")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async revoke(@Req() request: CorporateSessionRequest, @Body() body: unknown) {
    this.enabled();
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 0)
      return { status: "INVALID" };
    const session = await this.sessions.interactionSession(request);
    const result = await revokeDevMmBinding(this.source, process.env, session.principalId);
    return { status: result === "OK" ? "OK" : "INVALID" };
  }
}
