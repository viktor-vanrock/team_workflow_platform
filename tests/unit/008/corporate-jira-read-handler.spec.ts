import { describe, expect, it, vi } from "vitest";

import { TypeOrmOperationalAuthorityRepository } from "../../../packages/platform-persistence-typeorm/src/operational-authority.repository.ts";
import { createCorporateJiraAuthoritativeReadHandler } from "../../../packages/runtime-composition/src/jira/corporate-authoritative-read-handler.ts";
import { integrationConfigurationHash } from "../../../packages/runtime-composition/src/onboarding/configuration-hash.ts";

describe("corporate Jira read authority", () => {
  const environment = {
    profile: "non-local",
    environmentScope: "NON_PROD",
    deployment: { workspaceId: "workspace", projectIds: ["project"] },
  };
  it("rejects another project before querying or contacting Jira", async () => {
    const query = vi.fn();
    const jira = vi.fn();
    const handler = createCorporateJiraAuthoritativeReadHandler({
      source: { isInitialized: true, manager: { query } },
      environment,
      grants: [],
      factories: { jira },
    } as never);
    await expect(
      handler.read({ workspaceId: "workspace", projectId: "other", envelope: {} } as never),
    ).rejects.toThrow("CORPORATE_JIRA_READ_SCOPE_DENIED");
    expect(query).not.toHaveBeenCalled();
    expect(jira).not.toHaveBeenCalled();
  });
  it("rejects unsupported jobs instead of trusting webhook payloads", async () => {
    const query = vi.fn();
    const handler = createCorporateJiraAuthoritativeReadHandler({
      source: { isInitialized: true, manager: { query } },
      environment,
      grants: [],
      factories: {},
    } as never);
    await expect(
      handler.read({
        workspaceId: "workspace",
        projectId: "project",
        envelope: { kind: "IMPORT_DISCOVERY", connectionId: "id", externalEntityId: "issue" },
      } as never),
    ).rejects.toThrow("CORPORATE_JIRA_READ_JOB_UNSUPPORTED");
    expect(query).not.toHaveBeenCalled();
  });
  it("reads the configured issue and atomically applies its mapped status", async () => {
    const profile = {
      schemaVersion: 1,
      logicalRole: "QA_REQUEST_AUTHORITY",
      project: { id: "100" },
      identityPolicy: { requesterMode: "VERIFIED_REPORTER" },
      projectDiscriminatorFieldId: "customfield_123",
      statusMappings: [
        { rawStatusId: "17", rawStatusName: "Working", normalizedStatus: "IN_PROGRESS" },
      ],
      priorityMappings: [{ priorityId: "4", priorityName: "Normal", normalizedKey: "MEDIUM" }],
      mappingRef: { id: "mapping", version: 1 },
      connectionRef: { id: "connection", version: 1 },
    };
    const mapping = { projectDiscriminator: "project-key" },
      connection = { endpoint: "https://jira.example" },
      binding = { entries: [] };
    const profileRef = {
      id: "profile",
      version: 1,
      contentHash: integrationConfigurationHash("connector_profile", profile),
    };
    const mappingHash = integrationConfigurationHash("connector_mapping", mapping);
    const connectionRef = {
      id: "connection",
      version: 1,
      contentHash: integrationConfigurationHash("connection", connection),
    };
    const bindingRef = {
      id: "binding",
      version: 1,
      contentHash: integrationConfigurationHash("project_integration_binding", binding),
    };
    const row = {
      id: "operational",
      work_item_id: "work",
      project_integration_binding_ref: { id: bindingRef.id, version: bindingRef.version },
      connector_profile_ref: { id: profileRef.id, version: profileRef.version },
      connection_ref: { id: connectionRef.id, version: connectionRef.version },
      mapping_ref: { id: "mapping", version: 1 },
      profile_content: profile,
      profile_hash: profileRef.contentHash,
      mapping_content: mapping,
      mapping_hash: mappingHash,
      connection_content: connection,
      binding_content: binding,
      adapter_family: "jira-cloud-v3",
      adapter_contract_version: "1.0.0",
      sync_state: "SYNCED",
      freshness_state: "CURRENT",
    };
    const query = vi.fn<(sql: string, params?: readonly unknown[]) => Promise<unknown[]>>(
      async () => [row],
    );
    let assignee: { accountId: string } | null | undefined = { accountId: "jira-assignee" };
    const request = vi.fn(async () => ({
      json: async () => ({
        id: "10",
        key: "QA-10",
        fields: {
          project: { id: "100" },
          reporter: { accountId: "jira-user" },
          updated: "2026-01-01T00:00:00Z",
          customfield_123: "project-key",
          status: { id: "17", name: "Working" },
          ...(assignee === undefined ? {} : { assignee }),
        },
      }),
    }));
    const reduce = vi
      .spyOn(TypeOrmOperationalAuthorityRepository.prototype, "reduceObservation")
      .mockResolvedValue({
        disposition: "APPLIED",
        projection: { normalizedStatus: "IN_PROGRESS", revision: 1 },
      } as never);
    const handler = createCorporateJiraAuthoritativeReadHandler({
      source: { isInitialized: true, manager: { query } },
      environment,
      grants: [
        {
          binding: {
            provider: "JIRA",
            workspaceId: "workspace",
            projectId: "project",
            ref: { id: "grant" },
            profileRef,
            connectionRef,
          },
          integrationBindingRef: bindingRef,
        },
      ],
      factories: { jira: () => ({ request }) },
    } as never);
    const apply = await handler.read({
      id: "event",
      workspaceId: "workspace",
      projectId: "project",
      envelope: { kind: "BOUND_POLL", connectionId: "connection", externalEntityId: "10" },
    } as never);
    const writes = vi.fn(async () => []);
    await apply({
      query: async (sql: string, params: readonly unknown[]) =>
        sql.startsWith("SELECT b.*") ? await query(sql, params) : await writes(),
    } as never);
    expect(request).toHaveBeenCalledOnce();
    expect(reduce.mock.calls[0]?.[2]).toMatchObject({
      externalEntityId: "10",
      normalizedStatus: "IN_PROGRESS",
      requester: { externalPrincipalId: "jira-user" },
    });
    expect(writes).toHaveBeenCalled();
    expect(
      await handler.readAssignee({
        workspaceId: "workspace",
        projectId: "project",
        connectionId: "connection",
        externalEntityId: "10",
      }),
    ).toBe("jira-assignee");
    expect(request).toHaveBeenCalledTimes(2);
    assignee = null;
    expect(
      await handler.readAssignee({
        workspaceId: "workspace",
        projectId: "project",
        connectionId: "connection",
        externalEntityId: "10",
      }),
    ).toBeNull();
    assignee = undefined;
    await expect(
      handler.readAssignee({
        workspaceId: "workspace",
        projectId: "project",
        connectionId: "connection",
        externalEntityId: "10",
      }),
    ).rejects.toThrow("CORPORATE_JIRA_ASSIGNEE_UNAVAILABLE");
    vi.restoreAllMocks();
  });

  it("maps a verified Jira DC cancellation and applies it to the AWP work item", async () => {
    const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const draftId = "014a1180-bd9d-4904-9b77-91e917967aab";
    const profile = {
      schemaVersion: 1,
      logicalRole: "QA_REQUEST_AUTHORITY",
      project: { id: "20803" },
      projectDiscriminatorStrategy: "LABEL",
      projectDiscriminatorFieldId: "labels",
      effectMarkerStrategy: "LABEL",
      serviceReporter: "tuz_rndml_awp",
      identityPolicy: {
        requesterMode: "SERVICE_REPORTER_AWP_DRAFT",
        providerIdentityKind: "DC_STABLE_USER_ID",
      },
      statusMappings: [
        { rawStatusId: "10103", rawStatusName: "Отменён", normalizedStatus: "CANCELLED" },
      ],
      priorityMappings: [],
      mappingRef: { id: "mapping", version: 1 },
    };
    const mapping = { projectDiscriminator: "project-key" };
    const connection = { endpoint: "https://jira.example" };
    const binding = { entries: [] };
    const profileRef = {
      id: "profile",
      version: 1,
      contentHash: integrationConfigurationHash("connector_profile", profile),
    };
    const connectionRef = {
      id: "connection",
      version: 1,
      contentHash: integrationConfigurationHash("connection", connection),
    };
    const bindingRef = {
      id: "binding",
      version: 1,
      contentHash: integrationConfigurationHash("project_integration_binding", binding),
    };
    const row = {
      id: "operational",
      work_item_id: "work",
      source_draft_id: draftId,
      draft_author_id: "principal",
      work_author_id: "principal",
      requester_principal_id: "principal",
      project_integration_binding_ref: bindingRef,
      connector_profile_ref: profileRef,
      connection_ref: connectionRef,
      mapping_ref: { id: "mapping", version: 1 },
      profile_content: profile,
      profile_hash: profileRef.contentHash,
      mapping_content: mapping,
      mapping_hash: integrationConfigurationHash("connector_mapping", mapping),
      connection_content: connection,
      binding_content: binding,
      adapter_family: "jira-dc-10-v2",
      adapter_contract_version: "1.0.0",
      sync_state: "SYNCED",
      freshness_state: "CURRENT",
    };
    const query = vi.fn(async () => [row]);
    let assignee: { name: string; displayName?: string } | null = {
      name: "jira-dc-user",
      displayName: "Иван Петров",
    };
    const request = vi.fn(async () => ({
      json: async () => ({
        id: "10",
        key: "RNDB2C-10",
        fields: {
          project: { id: "20803" },
          reporter: { name: "tuz_rndml_awp" },
          labels: [`awp-p-${projectId}`, `awp-${draftId}`],
          updated: "2026-01-01T00:00:00Z",
          status: { id: "10103", name: "Отменён" },
          assignee,
          summary: "Проверить вход",
          description: "Описание проверки",
        },
      }),
    }));
    const reduce = vi
      .spyOn(TypeOrmOperationalAuthorityRepository.prototype, "reduceObservation")
      .mockResolvedValue({
        disposition: "APPLIED",
        projection: { normalizedStatus: "CANCELLED", revision: 2 },
      } as never);
    try {
      const handler = createCorporateJiraAuthoritativeReadHandler({
        source: { isInitialized: true, manager: { query } },
        environment: {
          ...environment,
          deployment: { workspaceId: "workspace", projectIds: [projectId] },
        },
        grants: [
          {
            binding: {
              provider: "JIRA",
              workspaceId: "workspace",
              projectId,
              ref: { id: "grant" },
              profileRef,
              connectionRef,
            },
            integrationBindingRef: bindingRef,
          },
        ],
        factories: { jira: () => ({ request }) },
      } as never);
      const apply = await handler.read({
        id: "event",
        workspaceId: "workspace",
        projectId,
        envelope: { kind: "BOUND_POLL", connectionId: "connection", externalEntityId: "10" },
      } as never);
      const writes = vi.fn<(sql: string) => Promise<unknown[]>>().mockResolvedValue([]);
      await apply({
        query: async (sql: string) =>
          sql.startsWith("SELECT b.*") ? await query() : await writes(sql),
      } as never);
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({ method: "GET", path: "/rest/api/2/issue/10" }),
      );
      expect(reduce.mock.calls[0]?.[2]).toMatchObject({
        normalizedStatus: "CANCELLED",
        requester: { canonicalPrincipalId: "principal" },
      });
      expect(
        writes.mock.calls.some(([sql]) =>
          sql.startsWith("UPDATE work_items SET normalized_status"),
        ),
      ).toBe(true);
      const writesBeforeRead = writes.mock.calls.length;
      expect(
        await handler.readAssignee({
          workspaceId: "workspace",
          projectId,
          connectionId: "connection",
          externalEntityId: "10",
        }),
      ).toBe("jira-dc-user");
      expect(
        await handler.readAssigneeIdentity({
          workspaceId: "workspace",
          projectId,
          connectionId: "connection",
          externalEntityId: "10",
        }),
      ).toEqual({ login: "jira-dc-user", displayName: "Иван Петров" });
      assignee = { name: "jira-dc-user" };
      expect(
        await handler.readAssigneeIdentity({
          workspaceId: "workspace",
          projectId,
          connectionId: "connection",
          externalEntityId: "10",
        }),
      ).toEqual({ login: "jira-dc-user", displayName: null });
      assignee = null;
      expect(
        await handler.readAssigneeIdentity({
          workspaceId: "workspace",
          projectId,
          connectionId: "connection",
          externalEntityId: "10",
        }),
      ).toBeNull();
      assignee = { name: "jira-dc-user", displayName: "Иван Петров" };
      expect(
        await handler.readTask({
          workspaceId: "workspace",
          projectId,
          connectionId: "connection",
          externalEntityId: "10",
        }),
      ).toEqual({
        key: "RNDB2C-10",
        title: "Проверить вход",
        status: "Отменён",
        assignee: "jira-dc-user",
        description: "Описание проверки",
      });
      expect(writes).toHaveBeenCalledTimes(writesBeforeRead);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
