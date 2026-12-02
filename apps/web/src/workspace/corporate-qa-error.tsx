import { Alert } from "@awp/platform-ui";

import { CorporateQaClientError } from "./corporate-qa-client.ts";

export function CorporateQaError({ error }: Readonly<{ error: unknown }>) {
  return (
    <Alert severity="error">
      {error instanceof CorporateQaClientError
        ? error.message
        : "Не удалось загрузить данные QA. Повторите попытку."}
    </Alert>
  );
}
