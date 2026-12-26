import { readFileSync } from "node:fs";

export function classifyModelResponse(body) {
  const text = body.toLowerCase();
  const categories = [];
  for (const [category, pattern] of [
    [
      "NO_DEPLOYMENT",
      /no (available |healthy )?(deployments?|models?|backends?)|no deployments available|no healthy upstream/,
    ],
    [
      "MODEL_OR_ROUTE",
      /model.{0,30}(not found|unknown|invalid)|unknown model|model_not_found|no route/,
    ],
    ["RATE_LIMIT", /rate.?limit|too many requests|resource.exhausted|quota|capacity/],
    ["TIMEOUT", /timeout|timed out|deadline.exceeded/],
    ["AUTH", /unauthorized|forbidden|authentication|permission.denied|invalid.api.key/],
    ["NETWORK", /connection (refused|reset|error)|connecterror|dns|name resolution|network.error/],
    [
      "REQUEST_FORMAT",
      /invalid.{0,25}(parameter|argument|request)|bad.request|unsupported.{0,25}(parameter|field|format)/,
    ],
    ["UPSTREAM", /upstream|service.unavailable|bad.gateway|gateway.timeout/],
    ["CONTEXT_LIMIT", /context.{0,25}(length|window|limit)|too many tokens/],
  ]) {
    if (pattern.test(text)) categories.push(category);
  }
  return categories.length ? categories.join(",") : "UNCLASSIFIED";
}

export async function runModelHttpProbes({ transport, config, token, timeoutMs }) {
  const results = [];
  const cases = [
    ["PLAIN", {}],
    ["JSON", { response_format: { type: "json_object" } }],
    [
      "TOOLS",
      {
        tools: [
          {
            type: "function",
            function: {
              name: "synthetic_check",
              description: "Synthetic check",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
        tool_choice: "auto",
      },
    ],
  ];
  for (const [name, options] of cases) {
    try {
      const response = await transport.fetch(config.endpoint, {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          model: config.model,
          stream: false,
          max_completion_tokens: 64,
          messages: [
            {
              role: "user",
              content: name === "JSON" ? 'Return JSON: {"answer":2}' : "What is 1+1?",
            },
          ],
          ...options,
        }),
      });
      const body = await response.text();
      const category = response.ok ? "NONE" : classifyModelResponse(body);
      results.push(
        `DEV_HERMES_HTTP_PROBE case=${name} httpStatus=${response.status} category=${category}`,
      );
    } catch (error) {
      const category = ["POLICY", "NETWORK", "TIMEOUT", "FORMAT"].includes(error?.category)
        ? error.category
        : "UNKNOWN";
      results.push(`DEV_HERMES_HTTP_PROBE case=${name} httpStatus=0 category=${category}`);
    }
  }
  return results;
}

async function run() {
  try {
    const { loadHermesServiceConfig, readHermesSecret } =
      await import("file:///workspace/packages/runtime-composition/src/hermes/service-config.ts");
    const { PinnedNetworkTransport } =
      await import("file:///workspace/packages/runtime-composition/src/pilot/network-policy.ts");
    const service = loadHermesServiceConfig();
    if (service.mode !== "openai-compatible" || !service.devMmClassifierEnabled) {
      console.log("DEV_HERMES_HTTP_PROBE state=DISABLED");
      return;
    }
    const config = JSON.parse(readFileSync(process.env.AWP_HERMES_CONFIG_PATH, "utf8"));
    const token = readHermesSecret(config.tokenFile);
    const transport = new PinnedNetworkTransport(
      config.network,
      config.caFile ? { tls: { ca: readFileSync(config.caFile, "utf8") } } : {},
    );
    for (const result of await runModelHttpProbes({
      transport,
      config,
      token,
      timeoutMs: service.modelTimeoutMs,
    }))
      console.log(result);
  } catch {
    console.log("DEV_HERMES_HTTP_PROBE state=CONFIG_UNAVAILABLE");
  }
}

if (process.argv[1] === "-") await run();
