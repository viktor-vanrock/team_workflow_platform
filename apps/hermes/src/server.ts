import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import {
  answerDevMmChat,
  classifyDevMmMessage,
  hermesBodyLimit,
  type HermesServiceConfig,
  modelFailure,
  parseDevMmChatRequest,
  parseDevMmClassifierRequest,
  parseHermesContextRequest,
  parseHermesRequest,
  planDevMmDirect,
  planDevMmThread,
  planDevMmTools,
  runDevMmAgentModelTurn,
  runHermesContext,
  runProjectModel,
} from "@awp/runtime-composition";

const send = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
};
async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > hermesBodyLimit) throw new Error("HERMES_BODY_TOO_LARGE");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}
export function createHermesServer(config: HermesServiceConfig) {
  const expected = Buffer.from(`Bearer ${config.token}`);
  const server = createServer(
    { requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 8192 },
    (request, response) => {
      void (async () => {
        if (request.method === "GET" && request.url === "/health/live")
          return send(response, 200, { service: "hermes", version: 1, status: "UP" });
        if (request.method === "GET" && request.url === "/health/ready") {
          if (request.headers.authorization) {
            const authorization = Buffer.from(request.headers.authorization);
            if (
              authorization.length !== expected.length ||
              !timingSafeEqual(authorization, expected)
            )
              return send(response, 401, { code: "HERMES_UNAUTHORIZED" });
          }
          const ready = config.ready();
          return send(response, ready ? 200 : 503, {
            service: "hermes",
            version: 1,
            ready,
            mode: config.mode,
          });
        }
        if (
          request.method !== "POST" ||
          ![
            "/v1/project-dialogue",
            "/v1/project-context",
            ...(config.devMmClassifierEnabled ? ["/v1/dev/mm-classify"] : []),
            ...(config.devMmChatEnabled ? ["/v1/dev/mm-chat"] : []),
          ].includes(request.url ?? "")
        )
          return send(response, 404, { code: "HERMES_ROUTE_NOT_FOUND" });
        const auth = Buffer.from(request.headers.authorization ?? "");
        if (auth.length !== expected.length || !timingSafeEqual(auth, expected))
          return send(response, 401, { code: "HERMES_UNAUTHORIZED" });
        if (!/^application\/json(?:;|$)/iu.test(request.headers["content-type"] ?? ""))
          return send(response, 400, { code: "HERMES_CONTENT_TYPE_INVALID" });
        if (Number(request.headers["content-length"] ?? 0) > hermesBodyLimit)
          return send(response, 413, { code: "HERMES_BODY_TOO_LARGE" });
        const diagnostics = request.headers["x-awp-hermes-diagnostics"] === "1";
        if (request.url === "/v1/dev/mm-chat") {
          const result = await answerDevMmChat(
            parseDevMmChatRequest(await body(request)),
            config.jsonModel,
            config.modelTimeoutMs,
          );
          return result
            ? send(response, 200, result)
            : send(response, 503, { code: "HERMES_CHAT_UNAVAILABLE" });
        }
        if (request.url === "/v1/dev/mm-classify") {
          const input = await body(request);
          if (input && typeof input === "object" && !Array.isArray(input) && "mode" in input) {
            const candidate = input as Record<string, unknown>;
            if (candidate.mode === "AGENT" && Object.keys(candidate).every((key) => ["mode", "messages", "skills"].includes(key)) && "messages" in candidate) {
              if (!config.devMmAgentModel) return send(response, 503, { code: "HERMES_AGENT_UNAVAILABLE" });
              try {
                return send(response, 200, await runDevMmAgentModelTurn(candidate.messages, config.devMmAgentModel, config.modelTimeoutMs, candidate.skills));
              } catch (error) {
                const formatError = error instanceof Error && ["HERMES_CONTRACT_INVALID", "DEV_MM_AGENT_PROTOCOL_INVALID", "DEV_MM_AGENT_MODEL_RESPONSE_INVALID"].includes(error.message);
                const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
                const failure: { reasonCode: string; httpStatus?: number } = formatError ? { reasonCode: "MODEL_FORMAT_ERROR" } : modelFailure(error, timeout);
                console.warn(`DEV_MM_HERMES_MODEL stage=AGENT code=${failure.reasonCode} httpStatus=${failure.httpStatus ?? 0}`);
                return send(response, 503, { code: "HERMES_AGENT_UNAVAILABLE" });
              }
            }
            if (candidate.mode === "DIRECT" && Object.keys(candidate).length === 2 && "messages" in candidate) {
              return send(response, 200, await planDevMmDirect(candidate.messages, config.jsonModel, config.modelTimeoutMs));
            }
            if (candidate.mode === "THREAD" && Object.keys(candidate).every((key) => ["mode", "message", "rootMessage", "history", "dialogue"].includes(key))) {
              const { message } = parseDevMmClassifierRequest({ message: candidate.message });
              const { message: rootMessage } = parseDevMmClassifierRequest({ message: candidate.rootMessage });
              if (candidate.history !== undefined && !Array.isArray(candidate.history))
                return send(response, 400, { code: "DEV_MM_THREAD_PLAN_INVALID" });
              if (candidate.dialogue !== undefined && !Array.isArray(candidate.dialogue))
                return send(response, 400, { code: "DEV_MM_THREAD_PLAN_INVALID" });
              return send(response, 200, await planDevMmThread({ rootMessage, message, ...(candidate.history ? { history: candidate.history as string[] } : {}), ...(candidate.dialogue ? { dialogue: candidate.dialogue as { role: "USER" | "BOT"; message: string }[] } : {}) }, config.jsonModel, config.modelTimeoutMs));
            }
            if (candidate.mode !== "TOOLS" || Object.keys(candidate).length !== 2)
              return send(response, 400, { code: "DEV_MM_TOOL_PLAN_INVALID" });
            return send(
              response,
              200,
              await planDevMmTools(
                parseDevMmClassifierRequest({ message: candidate.message }),
                config.jsonModel,
                config.modelTimeoutMs,
                config.devMmChatEnabled,
              ),
            );
          }
          return send(
            response,
            200,
            await classifyDevMmMessage(
              parseDevMmClassifierRequest(input),
              config.jsonModel,
              config.modelTimeoutMs,
              config.devMmChatEnabled,
            ),
          );
        }
        if (request.url === "/v1/project-context") {
          const result = await runHermesContext(
            parseHermesContextRequest(await body(request)),
            config.jsonModel,
            config.modelTimeoutMs,
          );
          if (diagnostics) return send(response, 200, result);
          const legacy = { ...result };
          delete legacy.reasonCode;
          delete legacy.httpStatus;
          return send(response, 200, legacy);
        }
        const input = parseHermesRequest(await body(request));
        const result = await runProjectModel(input, config.model, config.modelTimeoutMs);
        if (diagnostics) return send(response, 200, result);
        const legacy = { ...result };
        delete legacy.reasonCode;
        delete legacy.httpStatus;
        return send(response, 200, {
          ...legacy,
          ...(result.reasonCode ? { reasonCode: "MODEL_UNAVAILABLE" } : {}),
        });
      })().catch((error: unknown) => {
        if (!response.destroyed && !response.headersSent)
          send(
            response,
            error instanceof Error && error.message === "HERMES_BODY_TOO_LARGE" ? 413 : 400,
            { code: "HERMES_REQUEST_INVALID" },
          );
      });
    },
  );
  server.setTimeout(25000, (socket) => socket.destroy());
  return server;
}
