import type { DataSource } from "typeorm";

import {
  type QaResponseChannelResolver,
  QaUs2RetestLineageResolver,
} from "@awp/competency-qa/node";
import {
  CorporateProviderNotConfiguredError,
  type DeploymentPolicyValidationOptions,
  DurableQaCompletionApprovalRuntime,
  DurableQaCompletionRuntime,
  DurableQaDefectApprovalRuntime,
  DurableQaDefectPublicationRuntime,
  DurableQaDodRuntime,
  DurableQaReadinessRuntime,
  DurableQaVerdictRuntime,
  PublishedQaCompletionConfiguration,
  PublishedQaDefectPublicationConfiguration,
  PublishedQaDodPolicy,
  PublishedQaReadinessFacts,
  PublishedQaSessionRuntime,
  qaApiWithoutProvidersDev,
  type QaCompletionPins,
  type QaDefectPublicationPins,
  type QaDodPolicyPins,
  type QaReadinessPins,
  type RuntimeEnvironment,
} from "@awp/runtime-composition";

import type { CoreAgentGrantAuthority } from "./core-intake-http-api.ts";
import type { CorporateCommandAdmissionAuthority } from "./corporate-command-admission.ts";
import type { CorporateQaBindings } from "./corporate-qa.module.ts";
import { createCorporateQaIntakeConfiguration } from "./corporate-qa-intake-configuration.ts";

/** The host provides approved policies and ports; this composition never invents their contents. */
export interface CorporateQaCompositionOptions {
  readonly devGitLabSearch?: (input: string, signal: AbortSignal) => Promise<unknown>;
  readonly browserOrigin?: string;
  readonly readinessPins: readonly QaReadinessPins[];
  readonly dodPins: readonly QaDodPolicyPins[];
  readonly responseChannels: QaResponseChannelResolver;
  readonly agentAuthority: CoreAgentGrantAuthority;
  readonly commandAdmission: CorporateCommandAdmissionAuthority;
  readonly sessionAdmission: CorporateCommandAdmissionAuthority;
  readonly defectPins: readonly QaDefectPublicationPins[];
  readonly completionPins: readonly QaCompletionPins[];
  readonly stepUpPermissions: readonly string[];
  readonly policyValidation?: DeploymentPolicyValidationOptions;
}

export function createCorporateQaBindings(
  source: DataSource,
  environment: RuntimeEnvironment,
  options: CorporateQaCompositionOptions,
): CorporateQaBindings {
  const deployment = environment.deployment;
  if (
    !source.isInitialized ||
    environment.profile !== "non-local" ||
    !deployment ||
    !options?.responseChannels?.resolve ||
    !options.agentAuthority?.resolve ||
    !options.commandAdmission?.context ||
    !options.commandAdmission.guard?.assertEffectsAllowed ||
    !options.sessionAdmission?.context ||
    !options.sessionAdmission.guard?.assertEffectsAllowed ||
    !Array.isArray(options.readinessPins) ||
    !Array.isArray(options.dodPins) ||
    !Array.isArray(options.defectPins) ||
    !Array.isArray(options.completionPins) ||
    !Array.isArray(options.stepUpPermissions)
  )
    throw new Error("CORPORATE_QA_COMPOSITION_REQUIRED");
  const containsExactProjects = (pins: readonly { workspaceId: string; projectId: string }[]) =>
    pins.length <= deployment.projectIds.length &&
    (qaApiWithoutProvidersDev(options.policyValidation) || pins.length === deployment.projectIds.length) &&
    new Set(pins.map((pin) => pin.projectId)).size === pins.length &&
    pins.every(
      (pin) =>
        pin.workspaceId === deployment.workspaceId && deployment.projectIds.includes(pin.projectId),
    );
  if (
    !containsExactProjects(options.readinessPins) ||
    !containsExactProjects(options.dodPins) ||
    !containsExactProjects(options.defectPins) ||
    !containsExactProjects(options.completionPins)
  )
    throw new Error("CORPORATE_QA_PROJECT_PINS_INVALID");
  for (const readiness of options.readinessPins as readonly QaReadinessPins[]) {
    const dod = (options.dodPins as readonly QaDodPolicyPins[]).find(
      (pin) => pin.projectId === readiness.projectId,
    );
    const defect = (options.defectPins as readonly QaDefectPublicationPins[]).find(
      (pin) => pin.projectId === readiness.projectId,
    );
    const completion = (options.completionPins as readonly QaCompletionPins[]).find(
      (pin) => pin.projectId === readiness.projectId,
    );
    const same = (
      a: { id: string; version: number; contentHash: string },
      b: { id: string; version: number; contentHash: string },
    ) => a.id === b.id && a.version === b.version && a.contentHash === b.contentHash;
    if (
      !dod ||
      dod.contextRef.id !== readiness.contextRef.id ||
      dod.contextRef.version !== readiness.contextRef.version ||
      dod.contextRef.contentHash !== readiness.contextRef.contentHash ||
      !defect ||
      !completion ||
      !same(defect.bindingRef, readiness.bindingRef) ||
      !same(completion.bindingRef, readiness.bindingRef) ||
      !same(defect.requestAuthority.profileRef, readiness.profileRef) ||
      !same(defect.requestAuthority.connectionRef, readiness.connectionRef) ||
      !same(completion.profileRef, readiness.profileRef) ||
      !same(completion.connectionRef, readiness.connectionRef) ||
      !same(completion.mappingRef, defect.requestAuthority.mappingRef) ||
      defect.authorityScopeKey !== readiness.authorityScopeKey ||
      completion.authorityScopeKey !== readiness.authorityScopeKey
    )
      throw new Error("CORPORATE_QA_PROJECT_PINS_INVALID");
  }
  if (qaApiWithoutProvidersDev(options.policyValidation)) {
    const projects = new Set(
      (options.readinessPins as readonly QaReadinessPins[]).map((pin) => pin.projectId),
    );
    const remainingPins: readonly (readonly { projectId: string }[])[] = [
      options.dodPins,
      options.defectPins,
      options.completionPins,
    ];
    if (
      remainingPins.some(
        (pins) => pins.length !== projects.size || pins.some((pin) => !projects.has(pin.projectId)),
      )
    )
      throw new Error("CORPORATE_QA_PROJECT_PINS_INVALID");
  }
  if (qaApiWithoutProvidersDev(options.policyValidation) && !options.readinessPins.length) {
    const unavailable = (): never => {
      throw new CorporateProviderNotConfiguredError("JIRA");
    };
    return {
      ...(options.devGitLabSearch ? { devGitLabSearch: options.devGitLabSearch } : {}),
      intake: createCorporateQaIntakeConfiguration(
        source,
        environment,
        options.responseChannels,
        [],
        options.browserOrigin,
      ),
      agentAuthority: options.agentAuthority,
      commandAdmission: options.commandAdmission,
      session: { profiles: unavailable, admission: unavailable },
      readiness: { assess: unavailable, confirm: unavailable },
      defectPublication: { publish: unavailable },
      defectApproval: { approve: unavailable },
      dod: { assess: unavailable, prepareCompletion: unavailable },
      verdict: { create: unavailable, sign: unavailable, requestCosign: unavailable, approveCosign: unavailable },
      completion: { create: unavailable, publish: unavailable },
      completionApproval: { approve: unavailable },
      stepUpPermissions: options.stepUpPermissions,
    };
  }
  const policy = new PublishedQaDodPolicy(options.dodPins);
  const dod = new DurableQaDodRuntime(source, policy);
  const completion = new DurableQaCompletionRuntime(
    source,
    dod,
    new PublishedQaCompletionConfiguration(source, options.completionPins),
  );
  const defectPublication = new DurableQaDefectPublicationRuntime(
    source,
    new PublishedQaDefectPublicationConfiguration(options.defectPins),
  );
  return {
    ...(options.devGitLabSearch ? { devGitLabSearch: options.devGitLabSearch } : {}),
    intake: createCorporateQaIntakeConfiguration(
      source,
      environment,
      options.responseChannels,
      options.readinessPins,
      options.browserOrigin,
    ),
    agentAuthority: options.agentAuthority,
    commandAdmission: options.commandAdmission,
    session: new PublishedQaSessionRuntime(options.readinessPins, (context) => ({
      assertEffectsAllowed: async (scope, expectedVersion) => {
        const pilot = await options.sessionAdmission.context(scope, context.actor.principalId);
        return await options.sessionAdmission.guard.assertEffectsAllowed(
          scope,
          expectedVersion,
          pilot,
        );
      },
    })),
    readiness: new DurableQaReadinessRuntime(
      source,
      new PublishedQaReadinessFacts(source, options.readinessPins),
      new QaUs2RetestLineageResolver(),
    ),
    defectPublication,
    defectApproval: new DurableQaDefectApprovalRuntime(source, defectPublication),
    dod,
    verdict: new DurableQaVerdictRuntime(source, policy),
    completion,
    completionApproval: new DurableQaCompletionApprovalRuntime(source, completion),
    stepUpPermissions: options.stepUpPermissions,
  };
}
