import type { RuntimeEnvironment } from "@awp/runtime-composition";

import type { CorporateAgentGrantConfiguration } from "./extensions/corporate-agent-grant-authority.ts";
import type { CorporateQaHostConfig } from "./extensions/corporate-qa-config.ts";

export interface CorporateQaStartupContext {
  readonly browserOrigin?: string;
  readonly environment: RuntimeEnvironment;
  readonly qaConfig: CorporateQaHostConfig;
  readonly agentConfig: readonly CorporateAgentGrantConfiguration[];
  readonly devGitLabSearch?: (input: string, signal: AbortSignal) => Promise<unknown>;
}
