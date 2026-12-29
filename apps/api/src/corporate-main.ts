import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { NestExpressApplication } from "@nestjs/platform-express";

import type { TelemetryRuntime } from "@awp/platform-runtime-nest";
import {
  type CorporateConnectorFactories,
  type DeploymentStartup,
  PublishedDeploymentReferences,
} from "@awp/runtime-composition";

import type { CorporateQaStartupContext } from "./corporate-qa-startup-context.ts";
import {
  type CorporateQaCompositionOptions,
  createCorporateQaBindings,
} from "./extensions/corporate-qa-composition.ts";
import { assertCorporateQaDeploymentPins } from "./extensions/corporate-qa-config.ts";
import { createUnresolvedCorporateQaResponseChannels } from "./extensions/corporate-qa-response-channels.ts";
import { bootstrapApi, type PilotNonLocalApiEntrypoint } from "./main.ts";

/** The deployment host must construct the approved non-local dependencies explicitly. */
export async function bootstrapCorporateQaApi(
  telemetry: TelemetryRuntime,
  bindings: PilotNonLocalApiEntrypoint,
  startupContext?: CorporateQaStartupContext,
): Promise<NestExpressApplication> {
  if (!bindings.qa || !bindings.api.onboarding) throw new Error("CORPORATE_QA_BINDINGS_REQUIRED");
  return await bootstrapApi(telemetry, bindings, startupContext);
}

/** Compose the concrete QA runtimes only after the scoped connector factories are ready. */
export async function bootstrapCorporateQaApplication(
  telemetry: TelemetryRuntime,
  bindings: Omit<PilotNonLocalApiEntrypoint, "qa">,
  qaOptions: (
    connectors: CorporateConnectorFactories,
    deployment: DeploymentStartup,
  ) => Omit<
    CorporateQaCompositionOptions,
    | "readinessPins"
    | "dodPins"
    | "defectPins"
    | "completionPins"
    | "stepUpPermissions"
    | "responseChannels"
    | "devGitLabSearch"
  > &
    Partial<Pick<CorporateQaCompositionOptions, "responseChannels">>,
  setStartupStage: ((stage: string) => void) | undefined,
  startupContext: CorporateQaStartupContext,
): Promise<NestExpressApplication> {
  if (typeof qaOptions !== "function") throw new Error("CORPORATE_QA_BINDINGS_REQUIRED");
  setStartupStage?.("ENVIRONMENT");
  const policyValidation = { component: "api" as const, env: process.env };
  const { environment, qaConfig: config } = startupContext;
  setStartupStage?.("QA_CONFIG");
  setStartupStage?.("QA_PUBLICATIONS");
  if (!environment.deployment || !bindings.source.isInitialized)
    throw new Error("CORPORATE_QA_BINDINGS_REQUIRED");
  const publications = await new PublishedDeploymentReferences(
    bindings.source,
    environment.deployment,
    bindings.composition.startup.validationDeadlineMs,
    policyValidation,
  ).load(
    environment.deployment,
    AbortSignal.timeout(bindings.composition.startup.validationDeadlineMs),
  );
  assertCorporateQaDeploymentPins(config, publications.publications, policyValidation, environment.deployment);
  setStartupStage?.("API_STARTUP");
  return await bootstrapCorporateQaApi(
    telemetry,
    {
      ...bindings,
      qa: (connectors, deployment) => {
        const ports = qaOptions(connectors, deployment);
        return createCorporateQaBindings(bindings.source, environment, {
          ...ports,
          ...(startupContext.devGitLabSearch ? { devGitLabSearch: startupContext.devGitLabSearch } : {}),
          ...(startupContext.browserOrigin ? { browserOrigin: startupContext.browserOrigin } : {}),
          responseChannels: ports.responseChannels ?? createUnresolvedCorporateQaResponseChannels(),
          readinessPins: config.readinessPins,
          dodPins: config.dodPins,
          defectPins: config.defectPins,
          completionPins: config.completionPins,
          stepUpPermissions: config.stepUpPermissions,
          policyValidation,
        });
      },
    },
    startupContext,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  import("./corporate-host.ts")
    .then(async ({ startCorporateQaHost }) => {
      await startCorporateQaHost();
    })
    .catch(() => {
      // Configuration and network errors can contain credentials or locators.
      console.error("CORPORATE_QA_STARTUP_FAILED");
      process.exitCode = 1;
    });
}
