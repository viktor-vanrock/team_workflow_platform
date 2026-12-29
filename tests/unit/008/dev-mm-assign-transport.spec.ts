import { expect, it, vi } from "vitest";

import { restrictDevMmAssignTransport } from "../../../packages/runtime-composition/src/jira/dev-mm-assign-transport.ts";

it("only forwards a constrained Jira assignment write", async () => {
  const transport = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  const send = restrictDevMmAssignTransport(transport);
  const url = "https://tasks.sberdevices.ru/rest/api/2/issue/RNDB2C-12/assignee";
  const options = {
    method: "PUT",
    redirect: "error" as const,
    headers: { "content-type": "application/json" },
    body: '{"name":"ivan"}',
  };
  expect((await send(url, options)).status).toBe(204);
  for (const [badUrl, badOptions] of [
    [url + "?x=1", options],
    [url + "/extra", options],
    [url.replace("RNDB2C-12", "OTHER-12"), options],
    [url.replace("https://tasks.sberdevices.ru", "https://other.example"), options],
    [url, { ...options, method: "POST" }],
    [url, { ...options, body: '{"name":"ivan","x":true}' }],
    [
      url,
      {
        ...options,
        headers: { "content-type": "application/json", authorization: "Bearer secret" },
      },
    ],
  ] as const)
    await expect(send(badUrl, badOptions)).rejects.toThrow("DEV_MM_ASSIGN_TRANSPORT_DENIED");
  expect(transport).toHaveBeenCalledOnce();
});
