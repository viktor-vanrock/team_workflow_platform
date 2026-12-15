import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import type { JiraIssueRead } from "@awp/connector-jira";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { devJiraOnlyWorker } from "../pilot/deployment-config.ts";
import type { CorporateConnectorGrant } from "../pilot/connector-authority.ts";
import type { CorporateConnectorFactories } from "../pilot/connector-factories.ts";
import {
  corporateJiraObservationMappings,
  jiraServerAssignee,
  normalizeCorporateJiraObservation,
} from "./corporate-issue-observation.ts";
import { jiraMappingRuntimeContent } from "./qa-connection-content.ts";
import type { CorporateJiraCreateObservationAuthority } from "./qa-corporate-worker-steps.ts";

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("CORPORATE_JIRA_CREATE_OBSERVATION_INVALID");
  return value as Record<string, unknown>;
};

/** Read the actual Jira issue before persisting the create confirmation. */
export function createCorporateJiraCreateObservationAuthority(
  input: Readonly<{
    grants: readonly CorporateConnectorGrant[];
    factories: CorporateConnectorFactories;
    source: DataSource;
  }>,
): CorporateJiraCreateObservationAuthority {
  return {
    async read(command, pins, result) {
      const grants = input.grants.filter(
        ({ binding, integrationBindingRef }) =>
          binding.provider === "JIRA" &&
          binding.workspaceId === command.workspaceId &&
          binding.projectId === command.projectId &&
          integrationBindingRef.id === pins.bindingRef.id &&
          integrationBindingRef.version === pins.bindingRef.version &&
          binding.profileRef.id === pins.profileRef.id &&
          binding.profileRef.version === pins.profileRef.version &&
          binding.connectionRef.id === pins.connectionRef.id &&
          binding.connectionRef.version === pins.connectionRef.version,
      );
      if (grants.length !== 1 || !/^[A-Za-z0-9._-]{1,128}$/u.test(result.externalEntityId))
        throw new Error("CORPORATE_JIRA_CREATE_BINDING_REQUIRED");
      const content = pins.profileContent;
      const envelope = content.profileConfiguration
        ? object(content.profileConfiguration)
        : undefined;
      const profile = envelope ? object(envelope.value ?? envelope) : content;
      const mapping = jiraMappingRuntimeContent(pins.mappingContent as Record<string, unknown>);
      const maps = corporateJiraObservationMappings(profile);
      const project = object(profile.project),
        identity = object(profile.identityPolicy);
      const labelStrategy = profile.projectDiscriminatorStrategy === "LABEL";
      if (
        (!labelStrategy && identity.requesterMode !== "VERIFIED_REPORTER") ||
        typeof project.id !== "string" ||
        (!labelStrategy &&
          (typeof profile.projectDiscriminatorFieldId !== "string" ||
            !/^customfield_[0-9]+$/u.test(profile.projectDiscriminatorFieldId) ||
            typeof mapping.projectDiscriminator !== "string" ||
            !mapping.projectDiscriminator))
      )
        throw new Error("CORPORATE_JIRA_CREATE_PROFILE_UNSUPPORTED");
      if (
        labelStrategy &&
        (pins.adapterFamily === "jira-cloud-v3" ||
          profile.effectMarkerStrategy !== "LABEL" ||
          profile.projectDiscriminatorFieldId !== "labels" ||
          identity.requesterMode !== "SERVICE_REPORTER_AWP_DRAFT" ||
          identity.providerIdentityKind !== "DC_STABLE_USER_ID" ||
          typeof profile.serviceReporter !== "string" ||
          !profile.serviceReporter ||
          command.actor.kind !== "HUMAN" ||
          !command.source.intakeDraftId)
      )
        throw new Error("CORPORATE_JIRA_CREATE_PROFILE_UNSUPPORTED");
      const response = await input.factories.jira(grants[0]!.binding.ref.id).request({
        method: "GET",
        path: `/rest/api/${labelStrategy ? "2" : "3"}/issue/${encodeURIComponent(result.externalEntityId)}`,
        signal: AbortSignal.timeout(10_000),
      });
      const raw = object(await response.json()),
        fields = object(raw.fields),
        reporter = object(fields.reporter);
      if (labelStrategy) {
        const draftId = command.source.intakeDraftId!;
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
        const labels = fields.labels;
        const rows = (await input.source.query(
          "SELECT created_by FROM intake_drafts WHERE workspace_id=$1 AND project_id=$2 AND id=$3",
          [command.workspaceId, command.projectId, draftId],
        )) as readonly { created_by: string }[];
        if (
          !uuid.test(command.projectId) ||
          !uuid.test(draftId) ||
          object(fields.project).id !== project.id ||
          !Array.isArray(labels) ||
          !labels.includes(`awp-p-${command.projectId}`) ||
          !labels.includes(`awp-${draftId}`) ||
          (reporter.name ?? reporter.key) !== profile.serviceReporter ||
          rows.length !== 1 ||
          rows[0]!.created_by !== command.actor.principalId
        )
          throw new Error("CORPORATE_JIRA_CREATE_SCOPE_MISMATCH");
      } else if (
        object(fields.project).id !== project.id ||
        fields[String(profile.projectDiscriminatorFieldId)] !== mapping.projectDiscriminator ||
        typeof reporter.accountId !== "string" ||
        !reporter.accountId
      )
        throw new Error("CORPORATE_JIRA_CREATE_SCOPE_MISMATCH");
      const issue = {
        id: raw.id,
        key: raw.key,
        updated: fields.updated,
        fields: {
          ...fields,
          ...(labelStrategy ? { assignee: jiraServerAssignee(fields.assignee) } : {}),
          requester: {
            accountId: labelStrategy ? `awp:${command.actor.principalId}` : reporter.accountId,
          },
        },
      } as unknown as JiraIssueRead;
      const observation = normalizeCorporateJiraObservation({
        issue,
        ...maps,
        expectedExternalEntityId: result.externalEntityId,
        observationId: randomUUID(),
        observedAt: new Date().toISOString(),
        source: "CREATE_READ_BACK",
        profileRef: pins.profileRef,
        mappingRef: pins.mappingRef,
        connectionRef: pins.connectionRef,
        adapterFamily: pins.adapterFamily,
        adapterContractVersion: pins.adapterContractVersion,
      });
      if (observation.normalizedStatus !== "NEW")
        throw new Error("CORPORATE_JIRA_CREATE_STATUS_MISMATCH");
      const demoIssueUrl =
        labelStrategy &&
        devJiraOnlyWorker({ component: "worker", env: process.env }) &&
        command.workspaceId === devQaWorkspaceId &&
        command.projectId === devQaProjectId &&
        grants[0]!.binding.endpoint === "https://tasks.sberdevices.ru" &&
        typeof raw.key === "string" &&
        /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/u.test(raw.key)
          ? `https://tasks.sberdevices.ru/browse/${raw.key}`
          : undefined;
      return labelStrategy
        ? Object.freeze({
            ...observation,
            ...(demoIssueUrl ? { externalWebUrl: demoIssueUrl } : {}),
            requester: {
              ...observation.requester,
              canonicalPrincipalId: command.actor.principalId,
            },
          })
        : observation;
    },
  };
}
