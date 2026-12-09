import { assertExactRevisionRef } from "../../packages/platform-core/src/index.ts";
import { loadWorkspaceInstallationConfig } from "../../packages/runtime-composition/src/index.ts";

export function readDevBootstrapWorkspace(env: NodeJS.ProcessEnv) {
  try {
    const config = loadWorkspaceInstallationConfig(env);
    const ref = config.session.policyRef;
    assertExactRevisionRef(ref);
    if (Object.keys(ref).some((key) => !["id", "version", "contentHash"].includes(key)))
      throw new Error();
    return config;
  } catch {
    throw new Error("DEV_RUNTIME_BOOTSTRAP_WORKSPACE_CONFIG_INVALID");
  }
}
