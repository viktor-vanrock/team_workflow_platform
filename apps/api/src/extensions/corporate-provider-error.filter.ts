import { type ArgumentsHost, Catch, type ExceptionFilter } from "@nestjs/common";

import { CorporateProviderNotConfiguredError } from "@awp/runtime-composition";

@Catch(CorporateProviderNotConfiguredError)
export class CorporateProviderErrorFilter implements ExceptionFilter {
  catch(error: CorporateProviderNotConfiguredError, host: ArgumentsHost): void {
    host
      .switchToHttp()
      .getResponse<{ status(code: number): { json(body: unknown): void } }>()
      .status(409)
      .json({ code: error.message });
  }
}
