import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import { finalizeWorkspaceIdentityPolicy, workspaceIdentityPolicyDocument } from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import type { WorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { configureWorkspace } from "../../../tools/deploy/workspace-config.mts";

describe("workspace configure command", () => {
  it("updates and versions network while keeping the input and identity unchanged", () => {
    const directory = mkdtempSync(join(tmpdir(), "workspace-config-command-"));
    try {
      const input = join(directory, "input.json");
      const output = join(directory, "output.json");
      const unchangedOutput = join(directory, "unchanged.json");
      const changedIdentityOutput = join(directory, "identity.json");
      const example = readFileSync("infra/deploy/workspace.config.example.json", "utf8")
        .replaceAll("example.org", "example.test")
        .replace("REPLACE_WITH_POLICY_EXPIRY_UTC", new Date(Date.now() + 86_400_000).toISOString())
        .replace("REPLACE_WITH_KEYCLOAK_IP_CIDR", "192.0.2.1/32")
        .replace("REPLACE_WITH_CONFIGURED_MFA_ACR", "mfa")
        .replace("awp-api", "private-canary");
      const original = JSON.parse(example) as WorkspaceInstallationConfig;
      const { ref, ...networkDocument } = original.network;
      const workspace = finalizeWorkspaceIdentityPolicy({
        ...original,
        network: { ...networkDocument, ref: { ...ref, contentHash: pilotContentHash(networkDocument) as `sha256:${string}` } },
      });
      const inputText = JSON.stringify(workspace);
      writeFileSync(input, inputText);
      const command = (...args: string[]) => spawnSync(process.execPath, [
        "node_modules/tsx/dist/cli.mjs", "--tsconfig", "tsconfig.base.json", "tools/deploy/workspace-config.mts", ...args,
      ], { encoding: "utf8" });
      const expiry = new Date(Date.now() + 172_800_000).toISOString();
      const result = command(input, output, "--valid-until", expiry);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("WORKSPACE_CONFIGURATION_FINALIZED");
      expect(`${result.stdout}${result.stderr}`).not.toContain("private-canary");
      expect(readFileSync(input, "utf8")).toBe(inputText);
      const configured = JSON.parse(readFileSync(output, "utf8")) as WorkspaceInstallationConfig;
      const { ref: updatedRef, ...updatedNetwork } = configured.network;
      expect(updatedNetwork.validUntil).toBe(expiry);
      expect(updatedRef).toEqual({ ...workspace.network.ref, version: workspace.network.ref.version + 1, contentHash: pilotContentHash(updatedNetwork) });
      expect(configured.session.policyRef).toEqual(workspace.session.policyRef);
      expect(configured.session.policyRef.contentHash).toBe(pilotContentHash(workspaceIdentityPolicyDocument(configured)));
      configureWorkspace([output, unchangedOutput]);
      expect(JSON.parse(readFileSync(unchangedOutput, "utf8")) as unknown).toEqual(configured);
      const legacyInput = join(directory, "legacy-input.json");
      const legacyOutput = join(directory, "legacy-output.json");
      writeFileSync(legacyInput, JSON.stringify({ ...workspace, network: { ...workspace.network, ref: { ...workspace.network.ref, contentHash: `sha256:${"f".repeat(64)}` } } }));
      configureWorkspace([legacyInput, legacyOutput]);
      const canonicalized = JSON.parse(readFileSync(legacyOutput, "utf8")) as WorkspaceInstallationConfig;
      expect(canonicalized.network.ref.contentHash).toBe(workspace.network.ref.contentHash);
      expect(canonicalized.network.ref.version).toBe(workspace.network.ref.version + 1);
      expect(canonicalized.session.policyRef).toEqual(workspace.session.policyRef);

      const changed = { ...configured, tokens: { ...configured.tokens, audience: "another-audience" } };
      const changedInput = join(directory, "identity-input.json");
      writeFileSync(changedInput, JSON.stringify(changed));
      configureWorkspace([changedInput, changedIdentityOutput]);
      const identity = JSON.parse(readFileSync(changedIdentityOutput, "utf8")) as WorkspaceInstallationConfig;
      expect(identity.network.ref).toEqual(configured.network.ref);
      expect(identity.session.policyRef.version).toBe(configured.session.policyRef.version + 1);
      expect(identity.session.policyRef.contentHash).toBe(pilotContentHash(workspaceIdentityPolicyDocument(identity)));

      expect(() => configureWorkspace([input, "--valid-until", expiry])).toThrow();
      expect(() => configureWorkspace([input, input, "--valid-until", expiry])).toThrow();
      const missingOutput = command(input, "--valid-until", expiry);
      expect(missingOutput.status).not.toBe(0);
      expect(missingOutput.stderr).toContain("WORKSPACE_CONFIGURATION_INVALID");
      expect(`${missingOutput.stdout}${missingOutput.stderr}`).not.toContain("private-canary");
      for (const date of ["invalid", "2026-02-30", "2030-01-01T24:00:00Z", "2000-01-01T00:00:00Z"]) {
        const invalidOutput = join(directory, `invalid-${date.replaceAll(/[^a-z0-9]/giu, "-")}.json`);
        expect(() => configureWorkspace([input, invalidOutput, "--valid-until", date])).toThrow();
        expect(existsSync(invalidOutput)).toBe(false);
      }
      expect(readFileSync(input, "utf8")).toBe(inputText);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
