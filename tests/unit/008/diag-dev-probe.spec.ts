import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

it("classifies model error bodies without returning their contents", () => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { classifyModelResponse } from "./tools/deploy/diag-hermes-model.mjs";
    for (const text of [
      "No deployments available for secret-token",
      "upstream connection refused private-question",
      "rate limit exceeded",
      "an unknown failure with private-answer",
    ]) console.log(classifyModelResponse(text));
  `], { encoding: "utf8" });
  expect(output.trim().split("\n")).toEqual(["NO_DEPLOYMENT", "NETWORK,UPSTREAM", "RATE_LIMIT", "UNCLASSIFIED"]);
  expect(output).not.toMatch(/secret-token|private-question|private-answer/u);
});

it("probes three synthetic model request shapes and only returns safe results", () => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { runModelHttpProbes } from "./tools/deploy/diag-hermes-model.mjs";
    const requests = [];
    const transport = { fetch: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      if (requests.length === 3) throw { category: "NETWORK", secret: "private-token" };
      return new Response("no healthy upstream private-answer", { status: 503 });
    } };
    const results = await runModelHttpProbes({ transport, config: { endpoint: "https://example.test", model: "test" }, token: "private-token", timeoutMs: 1000 });
    console.log(results.join("\\n"));
    console.log(JSON.stringify(requests.map(request => [!!request.response_format, !!request.tools])));
  `], { encoding: "utf8" });
  expect(output).toContain("case=PLAIN httpStatus=503 category=NO_DEPLOYMENT,UPSTREAM");
  expect(output).toContain("case=JSON httpStatus=503 category=NO_DEPLOYMENT,UPSTREAM");
  expect(output).toContain("case=TOOLS httpStatus=0 category=NETWORK");
  expect(output).toContain('DEV_HERMES_HTTP_ERROR case=PLAIN body="no healthy upstream private-answer"');
  expect(output).toContain("[[false,false],[true,false],[false,true]]");
  expect(output).not.toMatch(/private-token/u);
});

it("marks only the synthetic plain request with a trace id", () => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { runModelHttpProbes } from "./tools/deploy/diag-hermes-model.mjs";
    const requests = [];
    const transport = { fetch: async (_url, options) => { requests.push(options); return new Response("error", { status: 500 }); } };
    const result = await runModelHttpProbes({ transport, config: { endpoint: "https://example.test", model: "test" }, token: "private-token", timeoutMs: 1000, requestId: "12345678-1234-4123-8123-123456789abc" });
    console.log(result.join("\\n"));
    console.log(JSON.stringify(requests.map(request => request.headers["x-request-id"] ?? null)));
  `], { encoding: "utf8" });
  expect(output).toContain("DEV_MODEL_PROBE_TRACE id=12345678-1234-4123-8123-123456789abc started=");
  expect(output).toContain('["12345678-1234-4123-8123-123456789abc",null,null]');
  expect(output).not.toContain("private-token");
});

it("prints only trace-matched log lines and redacts sensitive matches", () => {
  const trace = "12345678-1234-4123-8123-123456789abc";
  const output = execFileSync("awk", ["-v", "source=ROUTER", "-v", `trace=${trace}`, "-f", "tools/deploy/diag-model-trace.awk"], {
    encoding: "utf8", input: `unrelated private-question\n${trace} upstream failure https://example.test/private\n${trace} authorization private-token\n`,
  });
  expect(output).toContain("upstream failure [URL_REDACTED]");
  expect(output).toContain("[REDACTED_SENSITIVE_LINE]");
  expect(output).toContain("matched=2");
  expect(output).not.toMatch(/private-question|private-token|example\.test/u);
});

it("redacts known credentials and prevents injected log lines in the synthetic error", () => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { sanitizeModelError } from "./tools/deploy/diag-hermes-model.mjs";
    const text = 'bad private-token Bearer other-token password=secret-value https://example.test/private\\nINJECTED';
    console.log('DEV_HERMES_HTTP_ERROR case=PLAIN body=' + JSON.stringify(sanitizeModelError(text, 'private-token')));
  `], { encoding: "utf8" });
  expect(output).not.toMatch(/private-token|other-token|secret-value|example\.test/u);
  expect(output.trim().split("\n")).toHaveLength(1);
  expect(output).toContain("[REDACTED]");
});

it("compares previous and current agent requests without leaking response data", () => {
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { compareAgentRequests } from "./tools/deploy/diag-hermes-model.mjs";
    import { createDevMmAgentModel } from "./packages/runtime-composition/src/hermes/dev-mm-agent-model.ts";
    import { devMmJiraToolDefinition } from "./packages/runtime-composition/src/hermes/dev-mm-jira-skill.ts";
    const requests = [];
    const transport = { fetch: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return new Response("upstream connect error or disconnect/reset private-answer", { status: 503, headers: { server: "envoy private-token" } });
    } };
    const results = await compareAgentRequests({ createModel: createDevMmAgentModel, transport,
      config: { endpoint: "https://example.test", model: "test" }, token: "private-token", timeoutMs: 1000, tool: devMmJiraToolDefinition });
    const previous = requests[0].messages[0].content;
    const current = requests[1].messages[0].content;
    requests[0].messages[0].content = requests[1].messages[0].content;
    console.log(results.join("\\n"));
    console.log(JSON.stringify({ sameExceptPrompt: JSON.stringify(requests[0]) === JSON.stringify(requests[1]),
      legacyPrompt: !previous.includes("Never claim that a task was created"), currentPrompt: current.includes("Never claim that a task was created"), toolCount: requests[0].tools.length }));
  `], { encoding: "utf8" });
  expect(output).toContain("case=PREVIOUS httpStatus=503 signature=ENVOY_CONNECT_FAILURE proxy=ENVOY");
  expect(output).toContain("case=CURRENT httpStatus=503 signature=ENVOY_CONNECT_FAILURE proxy=ENVOY");
  expect(output).toContain('"sameExceptPrompt":true,"legacyPrompt":true,"currentPrompt":true,"toolCount":1');
  expect(output).not.toMatch(/private-token|private-answer/u);
});

it("reports a disabled synthetic Hermes model probe and only emits safe codes", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-hermes-model-"));
  try {
    writeFileSync(join(directory, "oc"), `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/hermes-demo ;;
  *"get pod hermes-demo"*status.phase*) echo Running ;;
  *"exec -i hermes-demo -c hermes -- node --import tsx"*)
    echo 'DEV_HERMES_HTTP_PROBE case=PLAIN httpStatus=503 category=NO_DEPLOYMENT,UPSTREAM'
    echo 'DEV_HERMES_HTTP_ERROR case=PLAIN body="synthetic failure"'
    echo 'DEV_HERMES_HTTP_PROBE case=JSON httpStatus=503 category=private-token'
    echo 'DEV_HERMES_AGENT_COMPARE case=PREVIOUS httpStatus=503 signature=ENVOY_CONNECT_FAILURE proxy=ENVOY'
    echo 'DEV_HERMES_AGENT_COMPARE case=CURRENT httpStatus=503 signature=OTHER proxy=private-token'
    ;;
  *"exec hermes-demo -c hermes -- node --import tsx"*)
    echo 'DEV_HERMES_MODEL_PROBE case=SINGLE state=OK httpStatus=0'
    echo 'DEV_HERMES_MODEL_PROBE case=STRUCTURED state=MODEL_HTTP_ERROR httpStatus=500'
    echo 'DEV_HERMES_MODEL_PROBE case=TRANSCRIPT state=WRONG_ANSWER httpStatus=0'
    echo 'DEV_HERMES_AGENT_PROBE case=TOOL_CALL state=OK httpStatus=0'
    echo 'DEV_HERMES_AGENT_PROBE case=TOOL_RESULT state=WRONG_ANSWER httpStatus=0'
    echo 'DEV_HERMES_AGENT_PROBE case=CHAT state=OK httpStatus=0 arbitrary-secret'
    echo 'DEV_HERMES_MODEL_PROBE case=TRANSCRIPT state=OK httpStatus=0 arbitrary-secret'
    echo 'arbitrary-stderr-secret' >&2
    ;;
esac
`, { mode: 0o755 });
    const run = (enabled: string) => execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, DIAG_HERMES_MODEL_PROBE: enabled },
    });
    const skipped = run("false");
    expect(skipped).toContain("DEV_HERMES_MODEL_PROBE state=SKIPPED_FLAG");
    expect(skipped).not.toContain("DEV_HERMES_MODEL_PROBE case=");
    const output = run("true");
    expect(output).toContain("DEV_HERMES_MODEL_PROBE case=SINGLE state=OK httpStatus=0");
    expect(output).toContain("DEV_HERMES_MODEL_PROBE case=STRUCTURED state=MODEL_HTTP_ERROR httpStatus=500");
    expect(output).toContain("DEV_HERMES_MODEL_PROBE case=TRANSCRIPT state=WRONG_ANSWER httpStatus=0");
    expect(output).toContain("DEV_HERMES_AGENT_PROBE case=TOOL_CALL state=OK httpStatus=0");
    expect(output).toContain("DEV_HERMES_AGENT_PROBE case=TOOL_RESULT state=WRONG_ANSWER httpStatus=0");
    expect(output).toContain("DEV_HERMES_HTTP_PROBE case=PLAIN httpStatus=503 category=NO_DEPLOYMENT,UPSTREAM");
    expect(output).toContain('DEV_HERMES_HTTP_ERROR case=PLAIN body="synthetic failure"');
    expect(output).toContain("DEV_HERMES_AGENT_COMPARE case=PREVIOUS httpStatus=503 signature=ENVOY_CONNECT_FAILURE proxy=ENVOY");
    expect(output).not.toContain("DEV_HERMES_AGENT_COMPARE case=CURRENT");
    expect(output).not.toContain("private-token");
    expect(output).not.toContain("DEV_HERMES_AGENT_PROBE case=CHAT");
    expect(output).not.toContain("arbitrary-");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("summarizes router errors without exposing log content", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-router-"));
  try {
    writeFileSync(join(directory, "oc"), `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/litellm-router-demo ;;
  *"get pod litellm-router-demo -o jsonpath={.spec.containers"*) echo litellm-router ;;
  *"logs litellm-router-demo"*) echo '500 InternalServerError private-question secret=private-token'; echo 'TypeError unsupported parameter private-answer'; echo 'connection refused'; echo '503 no healthy upstream'; echo '502 bad gateway'; echo '504 gateway timeout' ;;
esac
`, { mode: 0o755 });
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output).toContain("DEV_LLM_ROUTER_LOGS state=OK lines=6");
    expect(output).toContain("DEV_LLM_ROUTER_ERROR category=HTTP_500_OR_INTERNAL lines=1");
    expect(output).toContain("DEV_LLM_ROUTER_ERROR category=REQUEST_OR_FORMAT lines=1");
    expect(output).toContain("DEV_LLM_ROUTER_ERROR category=APPLICATION_EXCEPTION lines=1");
    expect(output).toContain("DEV_LLM_ROUTER_ERROR category=NETWORK lines=1");
    expect(output).toContain("DEV_LLM_ROUTER_ERROR category=HTTP_503 lines=1");
    expect(output).toContain("DEV_LLM_ROUTER_ERROR category=HTTP_502 lines=1");
    expect(output).toContain("DEV_LLM_ROUTER_ERROR category=HTTP_504 lines=1");
    expect(output).toContain("DEV_LLM_ROUTER_ERROR category=NO_DEPLOYMENT lines=1");
    expect(output).not.toContain("private-question");
    expect(output).not.toContain("private-token");
    expect(output).not.toContain("private-answer");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("reports unavailable router logs without exposing the error", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-router-denied-"));
  try {
    writeFileSync(join(directory, "oc"), `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/litellm-router-demo ;;
  *"get pod litellm-router-demo -o jsonpath={.spec.containers"*) echo litellm-router ;;
  *"logs litellm-router-demo"*) echo 'private-token' >&2; exit 1 ;;
esac
`, { mode: 0o755 });
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output).toContain("DEV_LLM_ROUTER_LOGS state=LOGS_UNAVAILABLE");
    expect(output).not.toContain("private-token");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("summarizes recent router and local sglang logs without printing their contents", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-model-services-"));
  try {
    writeFileSync(join(directory, "oc"), `#!/bin/sh
case "$*" in
  *"get pods -o name"*) printf '%s\\n' pod/litellm-router-demo pod/sglang-demo ;;
  *"get pod litellm-router-demo -o jsonpath={.spec.containers"*) echo litellm-router ;;
  *"get pod sglang-demo -o jsonpath={.spec.containers"*) echo model ;;
  *"get pod sglang-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"logs litellm-router-demo"*) echo 'sglang upstream_error 503 connection refused private-token' ;;
  *"logs sglang-demo"*) echo 'deepseek CUDA out of memory private-question' ;;
esac
`, { mode: 0o755 });
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output).toContain("DEV_MODEL_LOG_DETAIL source=ROUTER category=CONNECTION_REFUSED lines=1");
    expect(output).toContain("DEV_MODEL_LOG_DETAIL source=ROUTER category=UPSTREAM_UNAVAILABLE lines=1");
    expect(output).toContain("DEV_MODEL_POD source=SGLANG phase=Running");
    expect(output).toContain("DEV_MODEL_LOG_DETAIL source=SGLANG category=OUT_OF_MEMORY lines=1");
    expect(output).not.toMatch(/private-token|private-question/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("reports only the configured route target and sanitizes unrelated route metadata", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-model-route-"));
  try {
    writeFileSync(join(directory, "oc"), `#!/bin/sh
case "$*" in
  *"get routes"*) printf '%s\\n' 'llm-router-dev.apps.advosd.sberdevices.ru actual-router' 'other.example private-route' ;;
esac
`, { mode: 0o755 });
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output).toContain("DEV_MODEL_ROUTE namespace=INFRA service=actual-router");
    expect(output).not.toContain("private-route");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("follows the model route in aiportal to ready and unready pods", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-route-target-"));
  try {
    writeFileSync(join(directory, "oc"), `#!/bin/sh
case "$*" in
  *"-n d-rndml-infra get routes"*) echo 'other.example private-route' ;;
  *"-n d-rndml-aiportal get routes"*) echo 'llm-router-dev.apps.advosd.sberdevices.ru actual-router' ;;
  *"-n d-rndml-aiportal get endpoints actual-router"*) printf '%s\\n' 'Pod router-ready READY' 'Pod router-waiting NOT_READY' 'Node private-node READY' ;;
  *"-n d-rndml-aiportal get pod router-ready -o jsonpath={.spec.containers"*|*"-n d-rndml-aiportal get pod router-waiting -o jsonpath={.spec.containers"*) echo router ;;
  *"-n d-rndml-aiportal logs router-ready"*) echo 'upstream_error private-question' ;;
  *"-n d-rndml-aiportal logs router-waiting"*) echo 'connection refused private-answer' ;;
esac
`, { mode: 0o755 });
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output).toContain("DEV_MODEL_ROUTE namespace=INFRA state=NOT_FOUND");
    expect(output).toContain("DEV_MODEL_ROUTE namespace=AI_PORTAL service=actual-router");
    expect(output).toContain("DEV_MODEL_ROUTE_POD namespace=AI_PORTAL pod=router-ready endpoint=READY");
    expect(output).toContain("DEV_MODEL_ROUTE_POD namespace=AI_PORTAL pod=router-waiting endpoint=NOT_READY");
    expect(output).toContain("DEV_MODEL_LOG_DETAIL source=ROUTE_TARGET category=UPSTREAM_UNAVAILABLE lines=1");
    expect(output).toContain("DEV_MODEL_LOG_DETAIL source=ROUTE_TARGET category=CONNECTION_REFUSED lines=1");
    expect(output).not.toMatch(/private-route|private-node|private-question|private-answer/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("distinguishes unavailable route and endpoint access from missing pod targets", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-route-denied-"));
  try {
    writeFileSync(join(directory, "oc"), `#!/bin/sh
case "$*" in
  *"-n d-rndml-infra get routes"*) echo private-error >&2; exit 1 ;;
  *"-n d-rndml-aiportal get routes"*) printf '%s\\n' 'llm-router-dev.apps.advosd.sberdevices.ru denied' 'llm-router-dev.apps.advosd.sberdevices.ru empty' 'llm-router-dev.apps.advosd.sberdevices.ru external' ;;
  *"get endpoints denied"*) echo private-error >&2; exit 1 ;;
  *"get endpoints external"*) echo 'Node private-node READY' ;;
esac
`, { mode: 0o755 });
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output).toContain("DEV_MODEL_ROUTE namespace=INFRA state=LIST_UNAVAILABLE");
    expect(output).toContain("service=denied state=UNAVAILABLE");
    expect(output).toContain("service=empty state=NO_POD_TARGETS");
    expect(output).toContain("service=external state=NO_POD_TARGETS");
    expect(output).not.toMatch(/private-error|private-node|DEV_MODEL_ROUTE_POD/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("does not claim sglang is unavailable when its pod is not found locally", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-no-sglang-"));
  try {
    writeFileSync(join(directory, "oc"), `#!/bin/sh\nexit 0\n`, { mode: 0o755 });
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output).toContain("DEV_MODEL_LOG_SUMMARY source=SGLANG state=POD_NOT_FOUND_IN_NAMESPACE");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("includes safe classifier model diagnostics from Hermes logs", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-mm-model-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/hermes-demo ;;
  *"get pod hermes-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"get pod hermes-demo -o jsonpath={.spec.containers"*) echo hermes ;;
  *"logs hermes-demo"*) echo 'DEV_MM_HERMES_MODEL stage=CLASSIFIER code=MODEL_TIMEOUT httpStatus=0'; echo 'DEV_MM_HERMES_MODEL stage=THREAD code=MODEL_TIMEOUT httpStatus=0'; echo 'DEV_MM_HERMES_MODEL stage=DIRECT code=MODEL_HTTP_ERROR httpStatus=500'; echo '2026-12-25T06:57:01.123Z DEV_MM_THREAD_ATTEMPT attempt=1 outcome=INVALID reason=CLASSIFICATION_INVALID'; echo 'DEV_MM_THREAD_CLASSIFICATION attempt=1 shape=OBJECT intent=ASSIGNED_PERSON fields=41 extra=1 operation=OTHER name=INVALID login=MISSING scope=MISSING statuses=MISSING'; echo 'DEV_MM_THREAD_CLASSIFICATION attempt=2 shape=OBJECT intent=private-data'; echo 'DEV_MM_THREAD_FORMAT source=PLAN reason=CHAT_FIELDS'; echo 'DEV_MM_THREAD_FORMAT source=PLAN reason=private-data'; echo 'DEV_MM_HERMES_MODEL stage=CLASSIFIER code=MODEL_HTTP_ERROR httpStatus=401 secret=private-data' ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output).toContain(
      "DEV_MM_HERMES_MODEL stage=CLASSIFIER code=MODEL_TIMEOUT httpStatus=0",
    );
    expect(output).toContain("DEV_MM_HERMES_MODEL stage=THREAD code=MODEL_TIMEOUT httpStatus=0");
    expect(output).toContain("DEV_MM_HERMES_MODEL stage=DIRECT code=MODEL_HTTP_ERROR httpStatus=500");
    expect(output).toContain("DEV_MM_THREAD_FORMAT source=PLAN reason=CHAT_FIELDS");
    expect(output).toContain("2026-12-25T06:57:01.123Z DEV_MM_THREAD_ATTEMPT attempt=1 outcome=INVALID reason=CLASSIFICATION_INVALID");
    expect(output).toContain("DEV_MM_THREAD_CLASSIFICATION attempt=1 shape=OBJECT intent=ASSIGNED_PERSON fields=41 extra=1 operation=OTHER name=INVALID login=MISSING scope=MISSING statuses=MISSING");
    expect(output).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("includes only the safe Hermes outcome from worker logs", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-mm-hermes-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/worker-demo ;;
  *"get pod worker-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"get pod worker-demo -o jsonpath={.spec.containers"*) echo worker ;;
  *"logs worker-demo"*) echo 'DEV_MM_HERMES stage=CLASSIFIER code=UNKNOWN'; echo 'DEV_MM_HERMES stage=THREAD_ROOT code=OK'; echo 'DEV_MM_HERMES stage=THREAD_PLAN code=CLARIFY'; echo 'DEV_MM_HERMES stage=THREAD_PLAN code=UNAVAILABLE'; echo 'DEV_MM_THREAD_ACTION action=LIST'; echo 'DEV_MM_THREAD_CONTEXT stage=PREPARE candidates=2 accepted=1 private=1 choice=NONE'; echo 'DEV_MM_THREAD_CONTEXT stage=MODEL users=1 bots=1'; echo 'DEV_MM_THREAD_REPLIES stage=VERIFY state=OK posts=2 accepted=1'; echo 'DEV_MM_THREAD_EXEC reason=TASK_RESULT state=ANSWER'; echo 'DEV_MM_THREAD_RESULT state=ANSWER source=MATCH'; echo 'DEV_MM_THREAD_ACTION action=private-data'; echo 'DEV_MM_CONTEXT stage=PUBLIC_ROOT code=NOT_DELIVERED'; echo 'DEV_MM_CONTEXT stage=DIRECT_PLAN code=KEYS'; echo 'DEV_MM_CONTEXT stage=DIRECT_DELIVERY code=DELIVERED secret=private-data'; echo 'DEV_MM_DELIVERY stage=THREAD httpStatus=400'; echo 'DEV_MM_DELIVERY stage=DM httpStatus=400 secret=private-data'; echo 'DEV_MM_HERMES stage=CHAT code=FAILED secret=private-data' ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output).toContain("DEV_MM_HERMES stage=CLASSIFIER code=UNKNOWN");
    expect(output).toContain("DEV_MM_HERMES stage=THREAD_ROOT code=OK");
    expect(output).toContain("DEV_MM_HERMES stage=THREAD_PLAN code=CLARIFY");
    expect(output).toContain("DEV_MM_THREAD_ACTION action=LIST");
    expect(output).toContain("DEV_MM_THREAD_CONTEXT stage=PREPARE candidates=2 accepted=1 private=1 choice=NONE");
    expect(output).toContain("DEV_MM_THREAD_CONTEXT stage=MODEL users=1 bots=1");
    expect(output).toContain("DEV_MM_THREAD_REPLIES stage=VERIFY state=OK posts=2 accepted=1");
    expect(output).toContain("DEV_MM_THREAD_EXEC reason=TASK_RESULT state=ANSWER");
    expect(output).toContain("DEV_MM_THREAD_RESULT state=ANSWER source=MATCH");
    expect(output).not.toContain("DEV_MM_THREAD_ACTION action=private-data");
    expect(output).toContain("DEV_MM_HERMES stage=THREAD_PLAN code=UNAVAILABLE");
    expect(output).toContain("DEV_MM_CONTEXT stage=PUBLIC_ROOT code=NOT_DELIVERED");
    expect(output).toContain("DEV_MM_CONTEXT stage=DIRECT_PLAN code=KEYS");
    expect(output).toContain("DEV_MM_DELIVERY stage=THREAD httpStatus=400");
    expect(output).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("includes only safe agent stages and strips extra log content", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-mm-agent-"));
  try {
    writeFileSync(join(directory, "oc"), `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/worker-demo ;;
  *"get pod worker-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"get pod worker-demo -o jsonpath={.spec.containers"*) echo worker ;;
  *"logs worker-demo"*) echo 'DEV_MM_AGENT_FLOW stage=MODEL code=TOOL'; echo 'DEV_MM_AGENT stage=ANSWER code=CONTEXT_LIMIT'; echo 'DEV_MM_AGENT stage=ANSWER code=private-data'; echo 'DEV_MM_AGENT_FLOW stage=JIRA code=OK secret=private-data' ;;
esac
`, { mode: 0o755 });
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output).toContain("DEV_MM_AGENT_FLOW stage=MODEL code=TOOL");
    expect(output).toContain("DEV_MM_AGENT stage=ANSWER code=CONTEXT_LIMIT");
    expect(output).not.toContain("private-data");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it.each([
  ["", "DEV_JIRA_SEARCH found=1 multiple=0 unconfirmed=6", "DEV_JIRA_SEARCH state=DISABLED"],
  [
    "true",
    "DEV_JIRA_SEARCH found=1 multiple=0 unconfirmed=6",
    "DEV_JIRA_SEARCH found=1 multiple=0 unconfirmed=6",
  ],
  [
    "true",
    "DEV_JIRA_SEARCH state=UNAVAILABLE stage=DATABASE_CONFIG",
    "DEV_JIRA_SEARCH state=UNAVAILABLE stage=DATABASE_CONFIG",
  ],
  [
    "true",
    "DEV_JIRA_SEARCH state=UNAVAILABLE stage=DATABASE_CONFIG secret=private-data",
    "DEV_JIRA_SEARCH state=UNAVAILABLE",
  ],
  [
    "true",
    "DEV_JIRA_SEARCH found=1 multiple=0 unconfirmed=6 secret=private-data",
    "DEV_JIRA_SEARCH state=UNAVAILABLE",
  ],
])("requires explicit opt-in and filters Jira search output", (flag, result, expected) => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-jira-search-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/worker-demo ;;
  *"get pod worker-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"auth can-i"*) echo yes ;;
  *"exec -i worker-demo"*) printf '%s\\n' "$SEARCH_RESULT" ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        AWP_DIAG_JIRA_SEARCH: flag,
        SEARCH_RESULT: result,
      },
    });
    expect(output).toContain(expected);
    expect(output).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("uses the published deployment secret policy in the Jira search preflight", () => {
  const script = readFileSync("tools/deploy/diag-dev.sh", "utf8");
  expect(script).toContain(
    "new PublishedVaultSecretAuthorization(source, deployment.secretResolverPolicyRef,",
  );
  expect(script).not.toContain("new PublishedVaultSecretAuthorization(source, config.policyRef,");
});

it.each([
  ["DEV_WORKER_HERMES dns=OK tcp=OK", "DEV_WORKER_HERMES dns=OK tcp=OK"],
  ["DEV_WORKER_HERMES dns=FAILED tcp=NOT_CHECKED", "DEV_WORKER_HERMES dns=FAILED tcp=NOT_CHECKED"],
  ["DEV_WORKER_HERMES dns=OK tcp=TIMEOUT", "DEV_WORKER_HERMES dns=OK tcp=TIMEOUT"],
  [
    "DEV_WORKER_HERMES dns=OK tcp=OK secret=private-data",
    "DEV_WORKER_HERMES state=EXEC_UNAVAILABLE",
  ],
  ["private-data", "DEV_WORKER_HERMES state=EXEC_UNAVAILABLE"],
])("limits worker Hermes diagnostics to safe statuses", (result, expected) => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-hermes-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/worker-demo ;;
  *"get pod worker-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"auth can-i"*) echo yes ;;
  *"exec worker-demo -c worker -- node -e"*) printf '%s\\n' "$HERMES_PROBE" ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, HERMES_PROBE: result },
    });
    expect(output).toContain(expected);
    expect(output).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  [
    "DEV_WORKER_HERMES_ADDRESSES ipv4=10.1.2.3,10.1.2.4",
    "DEV_WORKER_HERMES_ADDRESSES ipv4=10.1.2.3,10.1.2.4",
  ],
  [
    "DEV_WORKER_HERMES_ADDRESSES state=IPV6_PRESENT",
    "DEV_WORKER_HERMES_ADDRESSES state=IPV6_PRESENT",
  ],
  [
    "DEV_WORKER_HERMES_ADDRESSES ipv4=10.1.2.999",
    "DEV_WORKER_HERMES_ADDRESSES state=EXEC_UNAVAILABLE",
  ],
  [
    "DEV_WORKER_HERMES_ADDRESSES ipv4=10.1.2.3 secret=private-data",
    "DEV_WORKER_HERMES_ADDRESSES state=EXEC_UNAVAILABLE",
  ],
  [
    "DEV_WORKER_HERMES_ADDRESSES ipv4=10.1.2.3\nprivate-data",
    "DEV_WORKER_HERMES_ADDRESSES state=EXEC_UNAVAILABLE",
  ],
])("filters Hermes DNS addresses and rejects extra output", (result, expected) => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-hermes-addresses-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/worker-demo ;;
  *"get pod worker-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"auth can-i"*) echo yes ;;
  *"DEV_WORKER_HERMES_ADDRESSES"*) printf '%s\\n' "$ADDRESS_PROBE" ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, ADDRESS_PROBE: result },
    });
    expect(output).toContain(expected);
    expect(output).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  ["DEV_WORKER_HERMES_TLS state=OK", "DEV_WORKER_HERMES_TLS state=OK"],
  ["DEV_WORKER_HERMES_TLS state=FAILED", "DEV_WORKER_HERMES_TLS state=FAILED"],
  ["DEV_WORKER_HERMES_TLS state=TIMEOUT", "DEV_WORKER_HERMES_TLS state=TIMEOUT"],
  ["DEV_WORKER_HERMES_TLS state=OK private-data", "DEV_WORKER_HERMES_TLS state=EXEC_UNAVAILABLE"],
  ["private-data", "DEV_WORKER_HERMES_TLS state=EXEC_UNAVAILABLE"],
])("limits TLS probe output to safe statuses", (result, expected) => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-hermes-tls-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/worker-demo ;;
  *"get pod worker-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"auth can-i"*) echo yes ;;
  *"DEV_WORKER_HERMES_TLS"*) printf '%s\\n' "$TLS_PROBE" ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, TLS_PROBE: result },
    });
    expect(output).toContain(expected);
    expect(output).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  ["worker istio-proxy", "KNOWN"],
  ["worker linkerd-proxy", "KNOWN"],
  ["worker", "NOT_SEEN"],
  ["worker private-data", "OTHER"],
  ["", "UNAVAILABLE"],
])("summarizes mesh sidecar indicators without listing container names", (containers, expected) => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-hermes-mesh-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/worker-demo ;;
  *"get pod worker-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"get pod worker-demo -o jsonpath={.spec.containers[*].name}"*) printf '%s\\n' "$CONTAINERS" ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, CONTAINERS: containers },
    });
    expect(output).toContain(`DEV_HERMES_MESH pod=WORKER sidecar=${expected}`);
    expect(
      output.split("=== Mesh sidecar indicators ===")[1]?.split("=== Exec permissions ===")[0],
    ).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  ["", "DEV_WORKER_HERMES_VAULT state=ALLOWED", "DEV_WORKER_HERMES_VAULT state=DISABLED"],
  ["true", "DEV_WORKER_HERMES_VAULT state=ALLOWED", "DEV_WORKER_HERMES_VAULT state=ALLOWED"],
  ["true", "DEV_WORKER_HERMES_VAULT state=DENIED", "DEV_WORKER_HERMES_VAULT state=DENIED"],
  [
    "true",
    "DEV_WORKER_HERMES_VAULT state=CONFIG_UNAVAILABLE",
    "DEV_WORKER_HERMES_VAULT state=CONFIG_UNAVAILABLE",
  ],
  [
    "true",
    "DEV_WORKER_HERMES_VAULT state=ALLOWED private-data",
    "DEV_WORKER_HERMES_VAULT state=EXEC_UNAVAILABLE",
  ],
  ["true", "private-data", "DEV_WORKER_HERMES_VAULT state=EXEC_UNAVAILABLE"],
])("requires opt-in and restricts Vault capability diagnostic output", (flag, result, expected) => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-hermes-vault-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/worker-demo ;;
  *"get pod worker-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"auth can-i"*) echo yes ;;
  *"exec -i worker-demo -c worker -- node -e"*) printf '%s\\n' "$VAULT_PROBE" ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        AWP_DIAG_HERMES_VAULT: flag,
        VAULT_PROBE: result,
      },
    });
    expect(output).toContain(expected);
    expect(output).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  ["DEV_JIRA_SEARCH_PREFLIGHT code=OK", "DEV_JIRA_SEARCH_PREFLIGHT code=OK"],
  ["DEV_JIRA_SEARCH_PREFLIGHT code=POLICY_DENIED", "DEV_JIRA_SEARCH_PREFLIGHT code=POLICY_DENIED"],
  [
    "DEV_JIRA_SEARCH_PREFLIGHT code=SECRET_POLICY_DENIED",
    "DEV_JIRA_SEARCH_PREFLIGHT code=SECRET_POLICY_DENIED",
  ],
  [
    "DEV_JIRA_SEARCH_PREFLIGHT code=OK token=private-data",
    "DEV_JIRA_SEARCH_PREFLIGHT code=UNAVAILABLE",
  ],
  ["private-data", "DEV_JIRA_SEARCH_PREFLIGHT code=UNAVAILABLE"],
])("only publishes safe Jira search preflight codes", (result, expected) => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-jira-preflight-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/worker-demo ;;
  *"get pod worker-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"auth can-i"*) echo yes ;;
  *"DEV_JIRA_SEARCH_PREFLIGHT"*) printf '%s\\n' "$PREFLIGHT_RESULT" ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, PREFLIGHT_RESULT: result },
    });
    expect(output).toContain(expected);
    expect(output).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  [
    "DEV_JIRA_QUEUE queued=8 queued_due=3 queued_no_effect=4 queued_command_marked=1 queued_jira_marked=2 queued_ambiguous=1",
    true,
  ],
  [
    "DEV_JIRA_QUEUE queued=8 queued_due=3 queued_no_effect=4 queued_command_marked=1 queued_jira_marked=2 queued_ambiguous=1 secret=private-data",
    false,
  ],
  ["database error private-data", false],
])("restricts Jira queue diagnostics to aggregate counts", (result, valid) => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-jira-queue-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/workspace-demo ;;
  *"get pod workspace-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"auth can-i"*) echo yes ;;
  *"DEV_JIRA_RECOVERY"*) printf '%s\\n' "$JIRA_QUEUE" ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, JIRA_QUEUE: result },
    });
    expect(output).toContain(valid ? result : "DEV_JIRA_QUEUE state=UNAVAILABLE");
    expect(output).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  [
    "DEV_JIRA_RECOVERY dispatched=4 dispatched_no_effect=2 dispatched_invocation_marked=1 ambiguous=7 manual_review=1 ambiguous_external_id=2",
    true,
  ],
  [
    "DEV_JIRA_RECOVERY dispatched=4 dispatched_no_effect=2 dispatched_invocation_marked=1 ambiguous=7 manual_review=1 ambiguous_external_id=2 secret=private-data",
    false,
  ],
  ["query failed private-data", false],
])("restricts Jira recovery diagnostics to aggregate counts", (result, valid) => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-jira-summary-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/workspace-demo ;;
  *"get pod workspace-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"auth can-i"*) echo yes ;;
  *"DEV_JIRA_RECOVERY"*) printf '%s\\n' "$JIRA_SUMMARY" ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, JIRA_SUMMARY: result },
    });
    expect(output).toContain(valid ? result : "DEV_JIRA_RECOVERY state=UNAVAILABLE");
    expect(output).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  [
    "DEV_WORKSPACE_SCHEMA core=265 bindingCode=PRESENT",
    "DEV_WORKSPACE_SCHEMA core=265 bindingCode=PRESENT",
  ],
  [
    "DEV_WORKSPACE_SCHEMA core=260 bindingCode=ABSENT",
    "DEV_WORKSPACE_SCHEMA core=260 bindingCode=ABSENT",
  ],
  [
    "DEV_WORKSPACE_SCHEMA core=265 bindingCode=PRESENT secret=private-data",
    "DEV_WORKSPACE_SCHEMA state=UNAVAILABLE",
  ],
  ["connection failed private-data", "DEV_WORKSPACE_SCHEMA state=UNAVAILABLE"],
])("prints only safe schema diagnostics for %s", (result, expected) => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-schema-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/workspace-demo ;;
  *"get pod workspace-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"auth can-i"*) echo yes ;;
  *"exec workspace-demo -- node --import tsx -e"*) printf '%s\\n' "$SCHEMA_RESULT" ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, SCHEMA_RESULT: result },
    });
    expect(output).toContain(expected);
    expect(output).not.toContain("private-data");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("shows safe probe results in current and previous diagnostics", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-probe-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/worker-demo ;;
  *"get pod worker-demo -o jsonpath={.status.phase}"*) echo Running ;;
  *"get pod worker-demo -o jsonpath={.spec.containers[*].name}"*) echo worker ;;
  *"logs worker-demo"*)
    case "$*" in *--since=60m*--tail=-1*--timestamps=true*) ;; *) exit 2 ;; esac
    case "$*" in
      *--previous*) echo '2026-12-18T10:00:00Z DEV_JIRA_PROBE operation=request.read status=UNAVAILABLE' ;;
      *) echo '2026-12-18T10:00:00Z DEV_JIRA_PROBE operation=request.create status=AVAILABLE' ;;
    esac
    echo '2026-12-18T10:00:01Z source=DB digest=private-digest deploymentId=private-deployment'
    echo '2026-12-18T10:00:02Z CORPORATE_JIRA_COMMAND_DEFERRED reasonCode=PILOT_PIN_CONFLICT draftId=private-id'
    echo '2026-12-18T10:00:03.123Z CORPORATE_JIRA_COMMAND_DEFERRED reasonCode=PROJECT_EFFECT_ONBOARDING_VERSION_CONFLICT'
    echo '2026-12-18T10:00:03.123Z CORPORATE_JIRA_COMMAND_DEFERRED reasonCode=DEPLOYMENT_REVISION_STALE'
    echo '2026-12-18T10:00:03.123Z CORPORATE_JIRA_COMMAND_DEFERRED reasonCode=OTHER_ERROR detail=CONNECTOR_BOUNDARY_DENIED errorClass=Error extra=private-data'
    echo '2026-12-18T10:00:04Z {"message":"worker.contribution.deferred","reasonCode":"DEFERRED"}'
    echo '2026-12-18T10:00:04Z {"message":"framework.log","reasonCode":"UNEXPECTED_FAILURE"}'
    echo '2026-12-18T10:00:04Z {"message":"framework.log"}'
    echo '2026-12-18T10:00:04Z {"message":"framework.log"}'
    echo 'invalid-time CORPORATE_JIRA_AUTHORITATIVE_READ_DEFERRED'
    echo '2026-12-18T10:00:05Z code=JIRA_EFFECT_MANUAL_REVIEW_REQUIRED draftId=private-id effectId=private-effect'
    echo '2026-12-18T10:00:06Z code=JIRA_EFFECT_AMBIGUOUS draftSuffix=deadbeef effectId=private-effect'
    echo '2026-12-18T10:00:07Z UNTRUSTED_MESSAGE code=PRIVATE_CUSTOM_CODE reasonCode=PRIVATE_REASON email=user@example.test'
    echo '2026-12-18T10:00:08Z UNTRUSTED_MESSAGE code=PRIVATE_CUSTOM_CODE reasonCode=PRIVATE_REASON'
    echo 'DEV_JIRA_CREATE code=LEASE_EXPIRED draftSuffix=deadbeef extra=private-data'
    echo 'DEV_JIRA_CREATE code=POST_ID_RECEIVED draftSuffix=deadbeef extra=private-data'
    echo 'DEV_JIRA_CREATE code=POST_ID_RECORDED draftSuffix=aaaaaaaa post_sent=true extra=private-data'
    echo 'DEV_JIRA_CREATE code=POST_ID_RECORDED draftSuffix=deadbeef extra=private-data'
    echo 'DEV_JIRA_CREATE code=POST_FAILED category=HTTP status=503 extra=private-data'
    echo 'DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=HTTP status=503 extra=private-data'
    echo 'DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=OTHER detail=CONNECTOR_BOUNDARY_DENIED errorClass=Error extra=private-data'
    echo 'DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=OTHER detail=DENY_SECRET_POLICY errorClass=Error post_sent=false extra=private-data'
    echo 'DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=OTHER detail=DENY_SECRET_POLICY errorClass=Error post_sent=false token=private-value'
    for detail in DENY_GUARD_DEPLOYMENT_STALE DENY_GUARD_ONBOARDING_VERSION DENY_GUARD_FENCE DENY_BINDING_CHAIN DENY_NETWORK_POLICY DENY_SECRET_UNAVAILABLE DENY_TIMEOUT DENY_TLS DENY_OTHER; do
      echo "DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=OTHER detail=$detail errorClass=Error post_sent=false"
    done
    echo 'DEV_JIRA_CREATE code=CREATE_FAILED stage=PRE_POST_CHECK category=OTHER extra=private-data'
    echo 'DEV_JIRA_CREATE code=CREATE_FAILED stage=PRIVATE_STAGE category=OTHER'
    echo 'DEV_JIRA_HTTP step=CREATE responseReceived=true httpStatus=201 bodyBytes=42 reauthAfterResponse=denied parsed=fail hasId=false detail=DENY_GUARD_FENCE extra=private-data'
    echo 'DEV_JIRA_HTTP step=CREATE responseReceived=false httpStatus=0 bodyBytes=0 elapsedMs=12400 reauthAfterResponse=not_reached parsed=fail hasId=false extra=private-data'
    echo 'DEV_JIRA_HTTP step=CREATE leaseRemainingMs=118000 responseReceived=false httpStatus=0 bodyBytes=0 elapsedMs=12400 reauthAfterResponse=not_reached parsed=fail hasId=false extra=private-data'
    echo 'DEV_JIRA_CREATE code=JIRA_CREATED draftSuffix=deadbeef leaseRemainingMs=117000 extra=private-data'
    for attempt in 1 2; do
      echo 'DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=OTHER detail=DENY_GUARD_FENCE errorClass=Error post_sent=true responseReceived=true httpStatus=201 bodyBytes=42 reauthAfterResponse=denied parsed=fail hasId=false detail=DENY_GUARD_FENCE draftSuffix=deadbeef extra=private-data'
    done
    echo 'DEV_JIRA_HTTP step=PRIVATE responseReceived=true httpStatus=201 bodyBytes=42 reauthAfterResponse=denied parsed=fail hasId=false detail=DENY_GUARD_FENCE'
    echo 'DEV_JIRA_MAINTENANCE code=REPORT_INVALID extra=private-data'
    echo 'DEV_MM_NOTIFY stage=POST_FAILED code=HTTP_403 httpStatus=403 draftSuffix=deadbeef extra=private-data'
    echo 'DEV_MM_NOTIFY stage=INTENT_SKIPPED code=EVENT_INVALID httpStatus=0 draftSuffix=--------'
    echo 'DEV_MM_NOTIFY stage=POST_FAILED code=PRIVATE httpStatus=403 draftSuffix=deadbeef'
    echo 'DEV_MM_NOTIFY_LOOP state=DISABLED code=MM_BINDING_MISSING'
    echo 'DEV_MM_POLL state=FAILED code=TIMEOUT httpStatus=0 extra=private-data'
    echo 'DEV_MM_POLL_LOOP state=STOPPED code=ANCHOR_MISSING extra=private-data'
    echo 'DEV_MM_POLL state=FAILED code=PRIVATE_CODE httpStatus=0'
    echo 'DEV_MM_POLL_LOOP state=STOPPED code=PRIVATE_CODE'
    echo 'code=MATTERMOST_DELIVERY_AMBIGUOUS extra=private-data'
    echo 'DEV_JIRA_CREATE code=UNTRUSTED draftSuffix=deadbeef'
    echo 'DEV_JIRA_PROBE operation=request.read status=AVAILABLE token=private-value'
    echo 'DEV_JIRA_PROBE_REJECTED code=REPORT_INVALID extra=private-data'
    echo 'QA_CONFIRM_REJECTED code=QA_JIRA_VALIDATION_EVIDENCE_PENDING correlationId=83c76017-8e71-442d-912c-4b29104e1341 extra=private-data'
    ;;
  *"auth can-i"*) echo no ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output.match(/DEV_JIRA_PROBE operation=request\.create status=AVAILABLE/g)).toHaveLength(
      1,
    );
    expect(output.match(/DEV_JIRA_PROBE operation=request\.read status=UNAVAILABLE/g)).toHaveLength(
      1,
    );
    expect(output).toContain("[redacted 3 sensitive lines]");
    expect(output).not.toContain("private-value");
    expect(output).not.toContain("private-data");
    expect(output).toContain(
      "DEV_MM_NOTIFY stage=POST_FAILED code=HTTP_403 httpStatus=403 draftSuffix=deadbeef",
    );
    expect(output).toContain(
      "DEV_MM_NOTIFY stage=INTENT_SKIPPED code=EVENT_INVALID httpStatus=0 draftSuffix=--------",
    );
    expect(output).toContain("DEV_MM_NOTIFY_LOOP state=DISABLED code=MM_BINDING_MISSING");
    expect(output.match(/DEV_MM_POLL state=FAILED code=TIMEOUT httpStatus=0/g)).toHaveLength(2);
    expect(output.match(/DEV_MM_POLL_LOOP state=STOPPED code=ANCHOR_MISSING/g)).toHaveLength(2);
    expect(output).not.toContain("PRIVATE_CODE");
    expect(output).toContain("code=MATTERMOST_DELIVERY_AMBIGUOUS");
    expect(
      output.match(
        /DEV_MM_NOTIFY stage=POST_FAILED code=HTTP_403 httpStatus=403 draftSuffix=deadbeef/g,
      ),
    ).toHaveLength(2);
    expect(output.match(/DEV_MM_NOTIFY_LOOP state=DISABLED code=MM_BINDING_MISSING/g)).toHaveLength(
      2,
    );
    expect(output).not.toContain("DEV_MM_NOTIFY stage=POST_FAILED code=PRIVATE");
    expect(output.match(/DEV_JIRA_CREATE code=LEASE_EXPIRED draftSuffix=deadbeef/g)).toHaveLength(
      2,
    );
    expect(output).not.toContain("DEV_JIRA_CREATE code=UNTRUSTED");
    expect(
      output.match(/DEV_JIRA_CREATE code=POST_ID_RECEIVED draftSuffix=deadbeef/g),
    ).toHaveLength(2);
    expect(
      output.match(/DEV_JIRA_CREATE code=POST_ID_RECORDED draftSuffix=deadbeef/g),
    ).toHaveLength(2);
    expect(output).toContain("code POST_ID_RECEIVED count=1");
    expect(output).toContain("code POST_ID_RECORDED count=2");
    expect(
      output.match(/DEV_JIRA_CREATE code=POST_ID_RECORDED draftSuffix=aaaaaaaa post_sent=true/g),
    ).toHaveLength(2);
    expect(
      output.match(
        /DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=OTHER detail=DENY_SECRET_POLICY post_sent=false responseReceived=UNKNOWN count=1/g,
      ),
    ).toHaveLength(2);
    for (const detail of [
      "DENY_GUARD_DEPLOYMENT_STALE",
      "DENY_GUARD_ONBOARDING_VERSION",
      "DENY_GUARD_FENCE",
      "DENY_BINDING_CHAIN",
      "DENY_NETWORK_POLICY",
      "DENY_SECRET_UNAVAILABLE",
      "DENY_TIMEOUT",
      "DENY_TLS",
      "DENY_OTHER",
    ]) {
      expect(
        output.match(
          new RegExp(`detail=${detail} post_sent=false responseReceived=UNKNOWN count=1`, "g"),
        ),
      ).toHaveLength(2);
    }
    expect(
      output.match(
        /DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=OTHER detail=CONNECTOR_BOUNDARY_DENIED post_sent=UNKNOWN responseReceived=UNKNOWN count=1/g,
      ),
    ).toHaveLength(2);
    expect(
      output.match(
        /CORPORATE_JIRA_COMMAND_DEFERRED reasonCode=OTHER_ERROR detail=CONNECTOR_BOUNDARY_DENIED errorClass=Error/g,
      ),
    ).toHaveLength(2);
    expect(output.match(/DEV_JIRA_CREATE code=POST_FAILED category=HTTP status=503/g)).toHaveLength(
      2,
    );
    expect(
      output.match(
        /DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=HTTP detail=UNKNOWN post_sent=UNKNOWN responseReceived=UNKNOWN count=1/g,
      ),
    ).toHaveLength(2);
    expect(
      output.match(
        /DEV_JIRA_CREATE code=CREATE_FAILED stage=PRE_POST_CHECK category=OTHER detail=UNKNOWN post_sent=UNKNOWN responseReceived=UNKNOWN count=1/g,
      ),
    ).toHaveLength(2);
    expect(output).not.toContain("PRIVATE_STAGE");
    expect(
      output.match(
        /DEV_JIRA_HTTP step=CREATE responseReceived=true httpStatus=201 bodyBytes=42 reauthAfterResponse=denied parsed=fail hasId=false detail=DENY_GUARD_FENCE/g,
      ),
    ).toHaveLength(2);
    expect(output).not.toContain("DEV_JIRA_HTTP step=PRIVATE");
    expect(output).toContain("leaseRemainingMs=118000 responseReceived=false");
    expect(output).toContain("draftSuffix=deadbeef leaseRemainingMs=117000");
    expect(
      output.match(
        /DEV_JIRA_HTTP step=CREATE responseReceived=false httpStatus=0 bodyBytes=0 elapsedMs=12400 reauthAfterResponse=not_reached parsed=fail hasId=false/g,
      ),
    ).toHaveLength(2);
    expect(
      output.match(
        /DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=OTHER detail=DENY_GUARD_FENCE errorClass=Error post_sent=true responseReceived=true httpStatus=201 bodyBytes=42 reauthAfterResponse=denied parsed=fail hasId=false detail=DENY_GUARD_FENCE draftSuffix=deadbeef/g,
      ),
    ).toHaveLength(2);
    expect(
      output.match(
        /stage=POST category=OTHER detail=DENY_GUARD_FENCE post_sent=true responseReceived=true count=2/g,
      ),
    ).toHaveLength(2);
    expect(output.match(/DEV_JIRA_MAINTENANCE code=REPORT_INVALID/g)).toHaveLength(2);
    expect(output.match(/DEV_JIRA_PROBE_REJECTED code=REPORT_INVALID/g)).toHaveLength(2);
    expect(
      output.match(/QA_CONFIRM_REJECTED code=QA_JIRA_VALIDATION_EVIDENCE_PENDING/g),
    ).toHaveLength(2);
    expect(output.match(/^source=DB$/gm)).toHaveLength(2);
    expect(output).toContain(
      "CORPORATE_JIRA_COMMAND_DEFERRED count=4 last=2026-12-18T10:00:03.123Z",
    );
    expect(output).toContain("worker.contribution.deferred count=1 last=2026-12-18T10:00:04Z");
    expect(output).toContain("CORPORATE_JIRA_AUTHORITATIVE_READ_DEFERRED count=1 last=unknown");
    expect(output).toContain("message framework.log count=3");
    expect(output).toContain("reasonCode PILOT_PIN_CONFLICT count=1");
    expect(output).toContain("reasonCode PROJECT_EFFECT_ONBOARDING_VERSION_CONFLICT count=1");
    expect(output).toContain("reasonCode DEPLOYMENT_REVISION_STALE count=1");
    expect(output).toContain("reasonCode DEFERRED count=1");
    expect(output).toContain("reasonCode UNEXPECTED_FAILURE count=1");
    expect(output).toContain("reasonCode OTHER count=1");
    expect(output).toContain("code OTHER count=3");
    expect(output).toContain("code=JIRA_EFFECT_MANUAL_REVIEW_REQUIRED");
    expect(output).toContain("code=JIRA_EFFECT_AMBIGUOUS draftSuffix=deadbeef");
    expect(output).not.toContain("reasonCode=PILOT_PIN_CONFLICT");
    for (const hidden of [
      "INVALID_WORKER_LOG_OPTIONS",
      "private-digest",
      "private-deployment",
      "private-id",
      "private-effect",
      "user@example.test",
      "PRIVATE_CUSTOM_CODE",
      "PRIVATE_REASON",
    ]) {
      expect(output).not.toContain(hidden);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("passes only closed bootstrap diagnostics through the pod log filter", () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-diag-bootstrap-"));
  try {
    writeFileSync(
      join(directory, "oc"),
      `#!/bin/sh
case "$*" in
  *"get pods -o name"*) echo pod/qa-api-bootstrap ;;
  *"get pod qa-api-bootstrap -o jsonpath={.status.phase}"*) echo Failed ;;
  *"get pod qa-api-bootstrap -o jsonpath={.spec.containers[*].name}"*) echo qa-runtime-bootstrap ;;
  *"logs qa-api-bootstrap"*)
    echo 'providers: mattermost=CONFIGURED extra=private-data'
    echo 'providers: mattermost=PRIVATE'
    echo 'DEV_RUNTIME_BOOTSTRAP_STEP step=QA_POLICIES code=DEV_QA_POLICY_CONFLICT errorClass=Error private-text'
    echo 'DEV_RUNTIME_BOOTSTRAP_STEP step=QA_POLICIES code=PRIVATE_CODE errorClass=Error'
    echo 'DEV_RUNTIME_BOOTSTRAP_STEP step=PRIVATE_STEP code=OTHER errorClass=Error'
    echo 'DEV_RUNTIME_BOOTSTRAP_STEP step=RUNTIME_BUNDLE code=OTHER errorClass=TypeError extra=private-data'
    echo 'DEV_RUNTIME_BOOTSTRAP_STEP step=JIRA_NETWORK_DEADLINE code=NETWORK_DEADLINE_REPOSITORY_ROW_VERSION errorClass=Error extra=private-data'
    echo 'DEV_RUNTIME_BOOTSTRAP_STEP step=JIRA_NETWORK_DEADLINE code=NETWORK_DEADLINE_ROW_VERSION_INVALID errorClass=Error extra=private-data'
    ;;
  *"auth can-i"*) echo no ;;
esac
`,
      { mode: 0o755 },
    );
    const output = execFileSync("sh", ["tools/deploy/diag-dev.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(output).toContain("providers: mattermost=CONFIGURED");
    expect(output).not.toContain("providers: mattermost=PRIVATE");
    expect(output).toContain(
      "DEV_RUNTIME_BOOTSTRAP_STEP step=QA_POLICIES code=DEV_QA_POLICY_CONFLICT errorClass=Error",
    );
    expect(output).toContain(
      "DEV_RUNTIME_BOOTSTRAP_STEP step=RUNTIME_BUNDLE code=OTHER errorClass=TypeError",
    );
    expect(output).toContain(
      "DEV_RUNTIME_BOOTSTRAP_STEP step=JIRA_NETWORK_DEADLINE code=NETWORK_DEADLINE_REPOSITORY_ROW_VERSION errorClass=Error",
    );
    expect(output).toContain(
      "DEV_RUNTIME_BOOTSTRAP_STEP step=JIRA_NETWORK_DEADLINE code=NETWORK_DEADLINE_ROW_VERSION_INVALID errorClass=Error",
    );
    for (const secret of ["private-text", "private-data", "PRIVATE_CODE", "PRIVATE_STEP"])
      expect(output).not.toContain(secret);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
