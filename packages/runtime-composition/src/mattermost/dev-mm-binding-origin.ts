import type { DeploymentPolicy } from "../pilot/deployment-config.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { devMmPollingEnabled } from "./dev-mm-poll-policy.ts";

export const devMmBindingExpectedOrigin = "https://workflow-platform.dev.sberdevices.ru";

export function devMmBindingBrowserOrigin(
  env: Readonly<Record<string, string | undefined>>,
  component: string,
  deployment: Pick<
    DeploymentPolicy,
    "environmentScope" | "workspaceId" | "projectIds" | "endpoints"
  >,
): string {
  const browsers = deployment.endpoints.filter((endpoint) => endpoint.purpose === "browser");
  if (
    component !== "worker" ||
    !devMmPollingEnabled(env) ||
    deployment.environmentScope !== "NON_PROD" ||
    deployment.workspaceId !== devQaWorkspaceId ||
    deployment.projectIds.length !== 1 ||
    deployment.projectIds[0] !== devQaProjectId ||
    browsers.length !== 1 ||
    browsers[0]?.url !== devMmBindingExpectedOrigin ||
    browsers[0]?.allowedOrigin !== devMmBindingExpectedOrigin
  )
    throw new Error("DEV_MM_BINDING_ORIGIN_DENIED");
  return browsers[0].url;
}
