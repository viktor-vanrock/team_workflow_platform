import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import {
  DOR_RULE_CODES,
  publishQaProjectContext,
  publishQaRiskReviewPolicy,
  qaAggregateSnapshotHash,
  type QaHumanActor,
} from "../../packages/competency-qa/src/node.ts";
import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { compiledQaDodPolicyRefs } from "../../packages/runtime-composition/src/pilot/dod-policy.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";

const workspaceId = devBootstrapWorkspaceId;
const projectId = devBootstrapProjectId;
const ids = {
  context: "0f8d6676-95bd-4fc2-bda8-bf6d9f149111",
  contextVersion: "0f8d6676-95bd-4fc2-bda8-bf6d9f149112",
  risk: "0f8d6676-95bd-4fc2-bda8-bf6d9f149113",
  riskVersion: "0f8d6676-95bd-4fc2-bda8-bf6d9f149114",
};

/** Fixed-scope demo bootstrap; replays are no-ops and conflicting revisions fail closed. */
export async function publishDevQaPolicies(source: DataSource, env: NodeJS.ProcessEnv) {
  if (env.AWP_ENVIRONMENT !== "NON_PROD" || env.AWP_SUPERADMIN_ENVIRONMENT !== "dev")
    throw new Error("DEV_QA_POLICY_ENVIRONMENT_DENIED");
  return source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-qa-policy:${workspaceId}:${projectId}`,
    ]);
    const identities = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_QA_POLICY_IDENTITY_REQUIRED");
    const actor = {
      kind: "SERVICE",
      principalId: identities[0]!.id,
      serviceKey: "dev-runtime-bootstrap",
    } as const;
    const projects = (await manager.query(
      "SELECT id FROM projects WHERE workspace_id=$1 AND id=$2 AND state='ACTIVE' FOR SHARE",
      [workspaceId, projectId],
    )) as unknown[];
    if (projects.length !== 1) throw new Error("DEV_QA_POLICY_PROJECT_REQUIRED");
    const network = (await manager.query(
      "SELECT r.semantic_body FROM runtime_configuration_headers h JOIN runtime_configuration_revisions r ON r.workspace_id=h.workspace_id AND r.configuration_id=h.configuration_id AND r.version=h.current_version AND r.content_hash=h.current_hash WHERE h.workspace_id=$1 AND h.configuration_id='qa-jira-network' AND h.state='PUBLISHED' AND r.valid_until>clock_timestamp() FOR SHARE OF h",
      [workspaceId],
    )) as { semantic_body: { publishedBy: string; validUntil: string; projectIds: string[] } }[];
    if (
      network.length !== 1 ||
      network[0]!.semantic_body.publishedBy !== actor.principalId ||
      network[0]!.semantic_body.projectIds.length !== 1 ||
      network[0]!.semantic_body.projectIds[0] !== projectId
    )
      throw new Error("DEV_QA_POLICY_NETWORK_REQUIRED");
    const validUntil = network[0]!.semantic_body.validUntil;
    const publishedAt = "2026-01-01T00:00:00.000Z";
    const audit = async (action: string, ref: unknown) => {
      const correlation = randomUUID();
      await manager.query(
        "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,$5,'SUCCEEDED','DEV_BOOTSTRAP',$6,$6,NULL,'INTERNAL',$7)",
        [randomUUID(), workspaceId, projectId, actor, action, correlation, { demo: true, ref }],
      );
    };
    const repo = new RuntimeConfigurationRepository();
    const policyRefs = [];
    for (const kind of ["target", "scope", "checklist"] as const) {
      const document = {
        schemaVersion: 1,
        demo: true,
        kind: `QA_DEMO_${kind.toUpperCase()}_POLICY`,
        projectId,
      };
      const ref = {
        id: `qa-jira-demo-${kind}-policy`,
        version: 1,
        contentHash: pilotContentHash(document) as `sha256:${string}`,
      };
      const rows = (await manager.query(
        "SELECT current_version,current_hash,state,kind FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
        [workspaceId, ref.id],
      )) as { current_version: number; current_hash: string; state: string; kind: string }[];
      if (rows.length) {
        if (
          rows.length !== 1 ||
          rows[0]!.current_version !== 1 ||
          rows[0]!.current_hash !== ref.contentHash ||
          rows[0]!.state !== "PUBLISHED" ||
          rows[0]!.kind !== "INPUT_PACKAGE"
        )
          throw new Error("DEV_QA_POLICY_CONFLICT");
        const existing = await repo.current(
          manager,
          { workspaceId, projectId },
          ref,
          "INPUT_PACKAGE",
        );
        if (
          existing.publishedBy !== actor.principalId ||
          existing.validUntil !== validUntil ||
          pilotContentHash(existing.document) !== ref.contentHash
        )
          throw new Error("DEV_QA_POLICY_CONFLICT");
      } else {
        const correlationId = randomUUID();
        await repo.publish(
          manager,
          {
            schemaVersion: 1,
            workspaceId,
            projectIds: [projectId],
            kind: "INPUT_PACKAGE",
            ref,
            document,
            publishedBy: actor.principalId,
            publishedAt: new Date().toISOString(),
            validUntil,
            correlationId,
          },
          0,
        );
        await audit("qa-demo-policy.bootstrap", ref);
      }
      policyRefs.push({
        kind: `${kind}-policy`,
        id: ref.id,
        version: "1",
        contentHash: ref.contentHash,
      });
    }
    // These demo-only records retain their actual SERVICE publisher. Domain types otherwise require a human publisher.
    const publisher = actor as unknown as QaHumanActor;
    const markDemo = <T extends { contentHash: string }>(value: T) => {
      const { contentHash: _hash, ...original } = value;
      void _hash;
      const body = { ...original, demo: true };
      return { ...body, contentHash: qaAggregateSnapshotHash(body as never) };
    };
    const risk = markDemo(
      publishQaRiskReviewPolicy({
        policyId: ids.risk,
        version: 1,
        scope: { workspaceId, projectId },
        actor: publisher,
        publishedAt,
      }),
    );
    const semanticRef = (key: string) => ({
      key,
      version: "1.0.0",
      contentHash: qaAggregateSnapshotHash(DOR_RULE_CODES as never),
    });
    const context = markDemo(
      publishQaProjectContext({
        contextId: ids.context,
        version: 1,
        workspaceId,
        projectId,
        allowedEnvironments: [
          { environmentId: "qa-demo-non-prod", revision: 1, scope: "NON_PROD" },
        ],
        allowedResponseChannelKinds: ["PLATFORM_WEB"],
        requestAuthorityRequirementKey: "qa-request-authority",
        defectDestinationRequirementKey: "defect-destination",
        allowedTargetPolicyRefs: [policyRefs[0]!],
        allowedScopePolicyRefs: [policyRefs[1]!],
        allowedChecklistPolicyRefs: [policyRefs[2]!],
        defaultTargetPolicyRef: policyRefs[0]!,
        defaultScopePolicyRef: policyRefs[1]!,
        defaultChecklistRefs: [policyRefs[2]!],
        projectRisk: "MEDIUM",
        maximumClassificationKey: "INTERNAL",
        dorRuleSetRef: semanticRef("qa.dor"),
        dodRuleSetRef: compiledQaDodPolicyRefs.rules,
        evidencePolicyRef: compiledQaDodPolicyRefs.evidence,
        riskReviewPolicyRef: { id: ids.risk, version: 1, contentHash: risk.contentHash },
        createdBy: publisher,
        publishedBy: publisher,
        publishedAt,
      }),
    );
    for (const item of [
      {
        header: "qa_risk_review_policies",
        revisions: "qa_risk_review_policy_versions",
        id: ids.risk,
        versionId: ids.riskVersion,
        content: risk,
      },
      {
        header: "qa_project_contexts",
        revisions: "qa_project_context_versions",
        id: ids.context,
        versionId: ids.contextVersion,
        content: context,
      },
    ]) {
      const rows = (await manager.query(
        `SELECT h.current_published_version_id,h.current_published_version,h.current_published_content_hash,v.content FROM ${item.header} h LEFT JOIN ${item.revisions} v ON v.id=h.current_published_version_id WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.id=$3 FOR UPDATE OF h`,
        [workspaceId, projectId, item.id],
      )) as {
        current_published_version_id: string;
        current_published_version: number;
        current_published_content_hash: string;
        content: unknown;
      }[];
      if (rows.length) {
        if (
          rows.length !== 1 ||
          rows[0]!.current_published_version_id !== item.versionId ||
          rows[0]!.current_published_version !== 1 ||
          rows[0]!.current_published_content_hash !== item.content.contentHash ||
          pilotContentHash(rows[0]!.content) !== pilotContentHash(item.content)
        )
          throw new Error("DEV_QA_POLICY_CONFLICT");
      } else {
        await manager.query(
          `INSERT INTO ${item.header}(id,workspace_id,project_id,resource_version) VALUES($1,$2,$3,1)`,
          [item.id, workspaceId, projectId],
        );
        await manager.query(
          `INSERT INTO ${item.revisions}(id,workspace_id,project_id,header_id,version,content_hash,content,published_by,published_at) VALUES($1,$2,$3,$4,1,$5,$6,$7,$8)`,
          [
            item.versionId,
            workspaceId,
            projectId,
            item.id,
            item.content.contentHash,
            item.content,
            actor,
            publishedAt,
          ],
        );
        await manager.query(
          `UPDATE ${item.header} SET current_published_version_id=$1,current_published_version=1,current_published_content_hash=$2,resource_version=2 WHERE id=$3`,
          [item.versionId, item.content.contentHash, item.id],
        );
        await audit("qa-demo-revision.bootstrap", {
          id: item.id,
          version: 1,
          contentHash: item.content.contentHash,
        });
      }
    }
    return {
      contextRef: { id: ids.context, version: 1, contentHash: context.contentHash },
      riskPolicyRef: { id: ids.risk, version: 1, contentHash: risk.contentHash },
    };
  });
}
