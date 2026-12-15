import { afterEach, describe, expect, it, vi } from "vitest";

import { createCorporateJiraCreateObservationAuthority } from "../../../packages/runtime-composition/src/jira/corporate-create-observation.ts";
import {
  qaJiraDevStatusMappings,
  qaJiraDevTarget,
} from "../../../packages/runtime-composition/src/jira/qa-jira-dev-mapping.ts";

const projectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const draftId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const principalId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ref = { id: "ref", version: 1 };

function fixture(demo = false) {
  const actualWorkspaceId = demo ? "50bd3ab1-059f-418a-82e2-3e6ffb98c59c" : "workspace";
  const actualProjectId = demo ? "014a1180-bd9d-4904-9b77-91e917967aaa" : projectId;
  const command = {
    workspaceId: actualWorkspaceId,
    projectId: actualProjectId,
    actor: { kind: "HUMAN", principalId },
    source: { intakeDraftId: draftId },
  };
  const profile = {
    ...qaJiraDevTarget,
    schemaVersion: 1,
    logicalRole: "QA_REQUEST_AUTHORITY",
    identityPolicy: {
      requesterMode: "SERVICE_REPORTER_AWP_DRAFT",
      providerIdentityKind: "DC_STABLE_USER_ID",
    },
    statusMappings: qaJiraDevStatusMappings,
    priorityMappings: [{ priorityId: "1", priorityName: "High", normalizedKey: "HIGH" }],
  };
  const pins = {
    bindingRef: ref,
    profileRef: ref,
    mappingRef: ref,
    connectionRef: ref,
    profileContent: profile,
    mappingContent: {},
    adapterFamily: "jira-dc-10-v2",
    adapterContractVersion: "1.0.0",
  };
  const fields = {
    project: { id: "20803" },
    labels: [`awp-p-${actualProjectId}`, `awp-${draftId}`],
    reporter: { name: "tuz_rndml_awp" },
    status: { id: "1", name: "Открыт" },
    updated: "2026-01-01T00:00:00Z",
  };
  const request = vi.fn(async () => ({
    json: async () => ({ id: "10", key: "RNDB2C-1", fields }),
  }));
  const source = { query: vi.fn(async () => [{ created_by: principalId }]) };
  const authority = createCorporateJiraCreateObservationAuthority({
    source,
    grants: [
      {
        binding: {
          provider: "JIRA",
          workspaceId: actualWorkspaceId,
          projectId: actualProjectId,
          endpoint: "https://tasks.sberdevices.ru",
          ref,
          profileRef: ref,
          connectionRef: ref,
        },
        integrationBindingRef: ref,
      },
    ],
    factories: { jira: () => ({ request }) },
  } as never);
  const read = () =>
    authority.read(command as never, pins as never, { externalEntityId: "10" } as never);
  return { fields, read, request, source, pins };
}

afterEach(() => vi.unstubAllEnvs());

describe("Jira DC create read-back", () => {
  it.each([
    ["NON_PROD", "dev", true],
    ["PROD", "dev", false],
    ["NON_PROD", "prod", false],
  ])(
    "exposes the demo issue URL only with both flags (%s, %s)",
    async (environment, superadmin, expected) => {
      vi.stubEnv("AWP_ENVIRONMENT", environment);
      vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", superadmin);
      const result = await fixture(true).read();
      expect(result.externalWebUrl).toBe(
        expected ? "https://tasks.sberdevices.ru/browse/RNDB2C-1" : undefined,
      );
    },
  );
  it("checks all labels, reporter and stored draft author", async () => {
    const { read, request } = fixture();
    const result = await read();
    expect(result.normalizedStatus).toBe("NEW");
    expect(result.requester.canonicalPrincipalId).toBe(principalId);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: "/rest/api/2/issue/10" }));
  });
  it.each(["project", "project label", "draft label", "reporter", "draft author"])(
    "rejects a mismatching %s",
    async (part) => {
      const { fields, read, source } = fixture();
      if (part === "project") fields.project.id = "999";
      if (part === "project label") fields.labels = [`awp-${draftId}`];
      if (part === "draft label") fields.labels = [`awp-p-${projectId}`];
      if (part === "reporter") fields.reporter.name = "other";
      if (part === "draft author") source.query.mockResolvedValue([{ created_by: "other" }]);
      await expect(read()).rejects.toThrow("CORPORATE_JIRA_CREATE_SCOPE_MISMATCH");
    },
  );
  it.each(["13600", "10611", "99999"])("does not confirm unknown status %s", async (statusId) => {
    const { fields, read } = fixture();
    fields.status.id = statusId;
    await expect(read()).rejects.toThrow("JIRA_STATUS_MAPPING_REQUIRED");
  });
  it("preserves the Cloud v3 reporter and custom-field path", async () => {
    const { read, request, source, pins, fields } = fixture();
    Object.assign(pins, {
      adapterFamily: "jira-cloud-v3",
      mappingContent: { projectDiscriminator: "PROJECT" },
    });
    Object.assign(pins.profileContent, {
      projectDiscriminatorStrategy: "CUSTOM_FIELD",
      projectDiscriminatorFieldId: "customfield_123",
      identityPolicy: { requesterMode: "VERIFIED_REPORTER" },
    });
    Object.assign(fields, { reporter: { accountId: "cloud-account" }, customfield_123: "PROJECT" });
    const result = await read();
    expect(result.requester.externalPrincipalId).toBe("cloud-account");
    expect(source.query).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: "/rest/api/3/issue/10" }));
  });
});
