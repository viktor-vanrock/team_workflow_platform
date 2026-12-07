import { qaApiWithoutProvidersDev } from "@awp/runtime-composition";

export { createCorporateTelemetryTransport } from "@awp/runtime-composition";

export function disableDevTelemetryExport(env: NodeJS.ProcessEnv): boolean {
  return (
    qaApiWithoutProvidersDev({ component: "api", env }) &&
    !env.AWP_TELEMETRY_CLIENT_CERT_PATH &&
    !env.AWP_TELEMETRY_CLIENT_KEY_PATH
  );
}
