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
    echo 'DEV_JIRA_CREATE code=LEASE_EXPIRED draftSuffix=deadbeef extra=private-data'
    echo 'DEV_JIRA_MAINTENANCE code=REPORT_INVALID extra=private-data'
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
      2,
    );
    expect(output.match(/DEV_JIRA_PROBE operation=request\.read status=UNAVAILABLE/g)).toHaveLength(
      2,
    );
    expect(output).toContain("[REDACTED sensitive line]");
    expect(output).not.toContain("private-value");
    expect(output).not.toContain("private-data");
    expect(output.match(/DEV_JIRA_CREATE code=LEASE_EXPIRED draftSuffix=deadbeef/g)).toHaveLength(
      4,
    );
    expect(output).not.toContain("DEV_JIRA_CREATE code=UNTRUSTED");
    expect(output.match(/DEV_JIRA_MAINTENANCE code=REPORT_INVALID/g)).toHaveLength(4);
    expect(output.match(/DEV_JIRA_PROBE_REJECTED code=REPORT_INVALID/g)).toHaveLength(4);
    expect(
      output.match(/QA_CONFIRM_REJECTED code=QA_JIRA_VALIDATION_EVIDENCE_PENDING/g),
    ).toHaveLength(4);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
