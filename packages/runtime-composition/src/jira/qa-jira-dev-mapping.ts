import type { JsonValue, Sha256Digest } from "@awp/platform-contracts";
import type {
  ConnectionMappingLifecycle,
  MappingContent,
  ProfileContent,
  ProfileLifecycle,
  WorkspaceContext,
} from "@awp/platform-core";

export const qaJiraDevTarget = Object.freeze({
  project: Object.freeze({ id: "20803", name: "RNDB2C" }),
  issueType: Object.freeze({ id: "10000", name: "Задача" }),
  projectDiscriminatorStrategy: "LABEL" as const,
  projectDiscriminatorFieldId: "labels",
  effectMarkerStrategy: "LABEL" as const,
  effectMarkerFieldId: "labels",
  markerProjectKey: "RNDB2C",
  serviceReporter: "tuz_rndml_awp",
  identityPolicy: Object.freeze({
    providerIdentityKind: "DC_STABLE_USER_ID",
    requesterMode: "SERVICE_REPORTER_AWP_DRAFT",
  }),
  directImport: Object.freeze({ confirmationMode: "DISABLED" }),
});

export const qaJiraDevRequestMapping = Object.freeze({
  projectDiscriminatorStrategy: "LABEL" as const,
  outputFieldAllowlist: Object.freeze(["summary", "description", "labels", "customfield_11002"]),
  requestCreateFieldIds: Object.freeze({ summary: "summary", description: "description" }),
  requestCreateFixedFields: Object.freeze({ customfield_11002: Object.freeze({ id: "10706" }) }),
});

export const qaJiraDevStatusMappings = Object.freeze(
  [
    { rawStatusId: "1", rawStatusName: "Открыт", normalizedStatus: "NEW" },
    { rawStatusId: "4", rawStatusName: "Переоткрыт", normalizedStatus: "NEW" },
    { rawStatusId: "10005", rawStatusName: "Готово к тестированию", normalizedStatus: "READY" },
    { rawStatusId: "3", rawStatusName: "В работе", normalizedStatus: "IN_PROGRESS" },
    { rawStatusId: "10400", rawStatusName: "QA", normalizedStatus: "IN_PROGRESS" },
    { rawStatusId: "12500", rawStatusName: "Code Review", normalizedStatus: "REVIEW" },
    { rawStatusId: "10900", rawStatusName: "Приостановлено", normalizedStatus: "BLOCKED" },
    { rawStatusId: "10614", rawStatusName: "Released", normalizedStatus: "DONE" },
    { rawStatusId: "10001", rawStatusName: "Сделан", normalizedStatus: "DONE" },
    { rawStatusId: "10103", rawStatusName: "Отменён", normalizedStatus: "CANCELLED" },
  ].map((mapping) => Object.freeze(mapping)),
);

export function buildQaJiraDevMapping(
  mapping: MappingContent,
  authorityScopeKey: string,
): MappingContent {
  if (!/^[a-z][a-z0-9._:-]{1,100}$/u.test(authorityScopeKey))
    throw new Error("JIRA_DEV_AUTHORITY_SCOPE_INVALID");
  if (
    !mapping.mapping.value ||
    typeof mapping.mapping.value !== "object" ||
    Array.isArray(mapping.mapping.value)
  )
    throw new Error("JIRA_DEV_PUBLICATION_TEMPLATE_INVALID");
  return {
    ...mapping,
    mapping: {
      ...mapping.mapping,
      value: {
        ...(mapping.mapping.value as Record<string, JsonValue>),
        ...qaJiraDevRequestMapping,
        authorityScopeKey,
      } as unknown as JsonValue,
    },
  };
}

export function buildQaJiraDevProfile(
  profile: ProfileContent,
  mappingRef: Readonly<{ id: string; version: number; contentHash: Sha256Digest }>,
): ProfileContent {
  if (
    !profile.profileConfiguration?.value ||
    typeof profile.profileConfiguration.value !== "object" ||
    Array.isArray(profile.profileConfiguration.value)
  )
    throw new Error("JIRA_DEV_PUBLICATION_TEMPLATE_INVALID");
  return {
    ...profile,
    mappingRef,
    capabilityConfigurations: profile.capabilityConfigurations.map((capability) =>
      capability.capabilityKey === "operational-work-item"
        ? {
            ...capability,
            operations: capability.operations.filter(
              (operation) => ["request.create", "request.read"].includes(operation.operation),
            ),
          }
        : capability,
    ),
    profileConfiguration: {
      ...profile.profileConfiguration,
      value: {
        ...(profile.profileConfiguration.value as Record<string, JsonValue>),
        ...qaJiraDevTarget,
        adapterFamily: "jira-dc-10-v2",
        mappingRef,
        statusMappings: qaJiraDevStatusMappings,
        operations: ["request.create", "request.read"],
        transitionMappings: [],
      } as unknown as JsonValue,
    },
  };
}

export async function publishQaJiraDevMappingAndProfile(
  input: Readonly<{
    context: WorkspaceContext;
    mappingLifecycle: ConnectionMappingLifecycle;
    profileLifecycle: ProfileLifecycle;
    mapping: MappingContent;
    profile: ProfileContent;
    authorityScopeKey: string;
    environment: Readonly<{ AWP_ENVIRONMENT?: string; AWP_SUPERADMIN_ENVIRONMENT?: string }>;
  }>,
) {
  if (
    input.environment.AWP_ENVIRONMENT !== "NON_PROD" ||
    input.environment.AWP_SUPERADMIN_ENVIRONMENT !== "dev"
  )
    throw new Error("JIRA_DEV_PUBLICATION_ENVIRONMENT_REQUIRED");
  if (!/^[a-z][a-z0-9._:-]{1,100}$/u.test(input.authorityScopeKey))
    throw new Error("JIRA_DEV_AUTHORITY_SCOPE_INVALID");
  if (
    !input.mapping.mapping.value ||
    typeof input.mapping.mapping.value !== "object" ||
    Array.isArray(input.mapping.mapping.value) ||
    !input.profile.profileConfiguration?.value ||
    typeof input.profile.profileConfiguration.value !== "object" ||
    Array.isArray(input.profile.profileConfiguration.value)
  )
    throw new Error("JIRA_DEV_PUBLICATION_TEMPLATE_INVALID");
  const mapping = await input.mappingLifecycle.createMapping(
    input.context,
    buildQaJiraDevMapping(input.mapping, input.authorityScopeKey),
  );
  const mappingValidation = await input.mappingLifecycle.validateMapping(
    input.context,
    mapping.id,
    mapping.version,
    mapping.resourceVersion,
  );
  if (mappingValidation.report.status !== "VALID")
    throw new Error(
      `JIRA_DEV_MAPPING_VALIDATION_FAILED:${mappingValidation.report.issues.map((issue) => issue.code).join(",")}`,
    );
  const publishedMapping = await input.mappingLifecycle.publishMapping(
    input.context,
    mapping.id,
    mapping.version,
    mappingValidation.revision.resourceVersion,
  );
  const mappingRef = {
    id: publishedMapping.id,
    version: publishedMapping.version,
    contentHash: publishedMapping.contentHash,
  };
  const profile = await input.profileLifecycle.createProfile(
    input.context,
    buildQaJiraDevProfile(input.profile, mappingRef),
  );
  const profileValidation = await input.profileLifecycle.validateProfile(
    input.context,
    profile.id,
    profile.version,
    profile.resourceVersion,
  );
  if (profileValidation.report.status !== "VALID")
    throw new Error(
      `JIRA_DEV_PROFILE_VALIDATION_FAILED:${profileValidation.report.issues.map((issue) => issue.code).join(",")}`,
    );
  const publishedProfile = await input.profileLifecycle.publishProfile(
    input.context,
    profile.id,
    profile.version,
    profileValidation.revision.resourceVersion,
  );
  return Object.freeze({ mapping: publishedMapping, profile: publishedProfile });
}
