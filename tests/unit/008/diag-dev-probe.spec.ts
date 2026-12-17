import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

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
    case "$*" in
      *--previous*) echo 'DEV_JIRA_PROBE operation=request.read status=UNAVAILABLE' ;;
      *) echo 'DEV_JIRA_PROBE operation=request.create status=AVAILABLE' ;;
    esac
    echo 'DEV_JIRA_PROBE operation=request.read status=AVAILABLE token=private-value'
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
      2,
    );
    expect(output.match(/DEV_JIRA_PROBE operation=request\.read status=UNAVAILABLE/g)).toHaveLength(
      2,
    );
    expect(output).toContain("[REDACTED sensitive line]");
    expect(output).not.toContain("private-value");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
