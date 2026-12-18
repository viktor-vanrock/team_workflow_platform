import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import type { MattermostProfileCandidate } from "../../packages/connector-mattermost/src/profile/mattermost-profile-validator.ts";
import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import {
  devMattermostChannelId,
  devMattermostEnabled,
} from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { integrationConfigurationHash } from "../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import { generateDevMattermostConfiguration } from "./dev-mattermost-configuration.mts";
import { generateDevMattermostMembershipEvidence } from "./dev-mattermost-membership-evidence.mts";
import { generateDevMattermostNetworkPolicy } from "./dev-mattermost-network-bootstrap.mts";
import { generateDevNetworkDeadlinePolicy } from "./dev-network-deadline-bootstrap.mts";

type Ref = Readonly<{ id: string; version: number; contentHash: `sha256:${string}` }>;

export async function publishDevMattermostConfiguration(
  source: DataSource,
  env: NodeJS.ProcessEnv,
  evidenceRef: Ref,
) {
  const scope = {
    workspaceId: devBootstrapWorkspaceId,
    projectId: devBootstrapProjectId,
    channelId: devMattermostChannelId,
  };
  if (!devMattermostEnabled(env, scope)) throw new Error("DEV_MATTERMOST_PUBLICATION_SCOPE_DENIED");
  if (evidenceRef.id !== "qa-mattermost-membership-evidence" || evidenceRef.version !== 1)
    throw new Error("DEV_MATTERMOST_PUBLICATION_EVIDENCE_INVALID");
  const network = generateDevMattermostNetworkPolicy(env);
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-mattermost-configuration:${scope.workspaceId}`,
    ]);
    const identities = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_MATTERMOST_PUBLICATION_IDENTITY_REQUIRED");
    const actor = identities[0]!.id;
    const projects = (await manager.query(
      "SELECT id FROM projects WHERE workspace_id=$1 AND id=$2 AND state='ACTIVE' FOR SHARE",
      [scope.workspaceId, scope.projectId],
    )) as unknown[];
    if (projects.length !== 1) throw new Error("DEV_MATTERMOST_PUBLICATION_PROJECT_REQUIRED");
    const repository = new RuntimeConfigurationRepository();
    const upgradedNetwork = generateDevNetworkDeadlinePolicy(env, true, false);
    const networkHeads = (await manager.query("SELECT current_version,current_hash FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2", [scope.workspaceId, network.ref.id])) as { current_version: number; current_hash: string }[];
    const networkRef = networkHeads.length === 1 && networkHeads[0]!.current_version === upgradedNetwork.ref.version && networkHeads[0]!.current_hash === upgradedNetwork.ref.contentHash ? upgradedNetwork.ref : network.ref;
    const publishedNetwork = await repository.current(
      manager,
      scope,
      networkRef,
      "NETWORK_POLICY",
    );
    if (
      publishedNetwork.publishedBy !== actor ||
      publishedNetwork.validUntil !== network.validUntil ||
      publishedNetwork.projectIds.length !== 1 ||
      publishedNetwork.projectIds[0] !== scope.projectId ||
      pilotContentHash(publishedNetwork.document) !== networkRef.contentHash
    )
      throw new Error("DEV_MATTERMOST_PUBLICATION_NETWORK_INVALID");
    const evidence = await repository.current(manager, scope, evidenceRef, "INPUT_PACKAGE");
    if (typeof evidence.document.recordedAt !== "string")
      throw new Error("DEV_MATTERMOST_PUBLICATION_EVIDENCE_INVALID");
    const expectedEvidence = generateDevMattermostMembershipEvidence({
      ...scope,
      env,
      recordedAt: evidence.document.recordedAt,
    });
    const evidenceAudits = (await manager.query(
      "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action='mattermost-demo-membership.bootstrap'",
      [scope.workspaceId, scope.projectId],
    )) as { actor: { kind?: string; principalId?: string }; attributes: { ref?: unknown } }[];
    if (
      evidence.publishedBy !== actor ||
      evidence.validUntil !== network.validUntil ||
      evidence.projectIds.length !== 1 ||
      evidence.projectIds[0] !== scope.projectId ||
      expectedEvidence.hash !== evidenceRef.contentHash ||
      pilotContentHash(evidence.document) !== evidenceRef.contentHash ||
      evidenceAudits.length !== 1 ||
      evidenceAudits[0]!.actor.kind !== "SERVICE" ||
      evidenceAudits[0]!.actor.principalId !== actor ||
      pilotContentHash(evidenceAudits[0]!.attributes.ref) !== pilotContentHash(evidenceRef)
    )
      throw new Error("DEV_MATTERMOST_PUBLICATION_EVIDENCE_INVALID");
    const rows = (await manager.query(
      `SELECT h.workspace_id,r.content,r.content_hash FROM connector_profile_headers h JOIN connector_profile_revisions r ON r.workspace_id=h.workspace_id AND r.header_id=h.id AND r.version=h.current_published_version WHERE r.status='PUBLISHED' AND (r.content->'connectorRef'->>'key'='mattermost.hermes-intake' OR r.content->>'connectorKey'='mattermost.hermes-intake') FOR SHARE OF h`,
    )) as { workspace_id: string; content: Record<string, unknown>; content_hash: string }[];
    const activeAliases: MattermostProfileCandidate[] = [];
    for (const row of rows) {
      if (integrationConfigurationHash("connector_profile", row.content) !== row.content_hash)
        throw new Error("DEV_MATTERMOST_PUBLICATION_ALIAS_INVALID");
      const envelope = row.content.profileConfiguration as
        { value?: Record<string, unknown> } | undefined;
      const profile = envelope?.value ?? row.content;
      const bot = profile.bot as { userId?: unknown } | undefined;
      const channels = profile.channelBindings as { channelId?: unknown }[] | undefined;
      const botUserId = bot?.userId ?? profile.botUserId;
      const channelIds = channels?.map((entry) => entry.channelId) ?? profile.channelIds;
      if (
        typeof profile.projectId !== "string" ||
        typeof profile.teamId !== "string" ||
        typeof botUserId !== "string" ||
        !Array.isArray(channelIds) ||
        !channelIds.every((id) => typeof id === "string")
      )
        throw new Error("DEV_MATTERMOST_PUBLICATION_ALIAS_INVALID");
      activeAliases.push({
        workspaceId: row.workspace_id,
        projectId: profile.projectId,
        teamId: profile.teamId,
        botUserId,
        channelIds: channelIds as string[],
      });
    }
    const generated = generateDevMattermostConfiguration({
      ...scope,
      env,
      evidence: expectedEvidence,
      activeAliases,
    });
    const descriptors = [
      {
        table: "connection",
        kind: "CONNECTION",
        content: generated.connection,
        ref: generated.connectionRef,
      },
      {
        table: "connector_profile",
        kind: "PROFILE",
        content: generated.profile,
        ref: generated.profileRef,
      },
    ] as const;
    const authorizationBasis = {
      kind: "WORKSPACE",
      policyVersion: "DEV_BOOTSTRAP",
      membershipRef: { id: actor, version: 1 },
      roleAssignmentRefs: [],
      entitlementRefs: [],
      skillContext: "NOT_APPLICABLE",
    };
    for (const descriptor of descriptors) {
      const existing = (await manager.query(
        `SELECT h.id,h.key,h.current_published_version,r.id AS revision_id,r.status,r.content,r.content_hash FROM ${descriptor.table}_headers h LEFT JOIN ${descriptor.table}_revisions r ON r.workspace_id=h.workspace_id AND r.header_id=h.id AND r.version=1 WHERE h.workspace_id=$1 AND (h.id=$2 OR h.key=$3) FOR UPDATE OF h`,
        [scope.workspaceId, descriptor.ref.id, descriptor.content.key],
      )) as {
        id: string;
        key: string;
        current_published_version: number;
        revision_id: string;
        status: string;
        content: Record<string, unknown>;
        content_hash: string;
      }[];
      if (existing.length) {
        const row = existing[0]!;
        if (
          existing.length !== 1 ||
          row.id !== descriptor.ref.id ||
          row.key !== descriptor.content.key ||
          row.current_published_version !== 1 ||
          row.status !== "PUBLISHED" ||
          row.content_hash !== descriptor.ref.contentHash ||
          row.content.id !== row.id ||
          row.content.revisionId !== row.revision_id ||
          row.content.workspaceId !== scope.workspaceId ||
          row.content.version !== 1 ||
          row.content.createdBy !== actor ||
          pilotContentHash(row.content.authorizationBasis) !==
            pilotContentHash(authorizationBasis) ||
          integrationConfigurationHash(descriptor.table, row.content) !== descriptor.ref.contentHash
        )
          throw new Error("DEV_MATTERMOST_PUBLICATION_CONFLICT");
        const reports = (await manager.query(
          "SELECT 1 FROM integration_validation_reports WHERE workspace_id=$1 AND project_id IS NULL AND subject_kind=$2 AND subject_id=$3 AND subject_version=1 AND outcome='VALID' AND content_hash=$4",
          [scope.workspaceId, descriptor.kind, descriptor.ref.id, descriptor.ref.contentHash],
        )) as unknown[];
        const audits = (await manager.query(
          "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action='mattermost-configuration.bootstrap' AND attributes->>'id'=$3",
          [scope.workspaceId, scope.projectId, descriptor.ref.id],
        )) as {
          actor: { kind?: string; principalId?: string };
          attributes: { kind?: string; contentHash?: string; version?: number };
        }[];
        if (
          reports.length !== 1 ||
          audits.length !== 1 ||
          audits[0]!.actor.kind !== "SERVICE" ||
          audits[0]!.actor.principalId !== actor ||
          audits[0]!.attributes.kind !== descriptor.kind ||
          audits[0]!.attributes.contentHash !== descriptor.ref.contentHash ||
          audits[0]!.attributes.version !== 1
        )
          throw new Error("DEV_MATTERMOST_PUBLICATION_CONFLICT");
      } else {
        const revisionId = randomUUID();
        const content = {
          ...descriptor.content,
          id: descriptor.ref.id,
          revisionId,
          workspaceId: scope.workspaceId,
          version: 1,
          createdAt: new Date().toISOString(),
          createdBy: actor,
          authorizationBasis,
        };
        await manager.query(
          `INSERT INTO ${descriptor.table}_headers(id,workspace_id,key,current_published_version,row_version) VALUES($1,$2,$3,1,1)`,
          [descriptor.ref.id, scope.workspaceId, descriptor.content.key],
        );
        await manager.query(
          `INSERT INTO ${descriptor.table}_revisions(id,workspace_id,header_id,version,status,content,content_hash,created_at) VALUES($1,$2,$3,1,'PUBLISHED',$4,$5,clock_timestamp())`,
          [
            revisionId,
            scope.workspaceId,
            descriptor.ref.id,
            JSON.stringify(content),
            descriptor.ref.contentHash,
          ],
        );
        await manager.query(
          "INSERT INTO integration_validation_reports(id,workspace_id,project_id,subject_kind,subject_id,subject_version,outcome,content_hash,report,created_at) VALUES($1,$2,NULL,$3,$4,1,'VALID',$5,$6,clock_timestamp())",
          [
            randomUUID(),
            scope.workspaceId,
            descriptor.kind,
            descriptor.ref.id,
            descriptor.ref.contentHash,
            JSON.stringify({
              checks: [{ key: "dev-mattermost-fixed-scope", outcome: "PASS" }],
              actor: { kind: "SERVICE", principalId: actor },
              demo: true,
            }),
          ],
        );
        const correlation = randomUUID();
        await manager.query(
          "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'mattermost-configuration.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
          [
            randomUUID(),
            scope.workspaceId,
            scope.projectId,
            { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
            correlation,
            {
              kind: descriptor.kind,
              id: descriptor.ref.id,
              version: 1,
              contentHash: descriptor.ref.contentHash,
            },
          ],
        );
      }
    }
    const bindingId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149204";
    const bindingKey = "dev-mattermost-project-binding";
    const capability = generated.profile.capabilityConfigurations[0]!;
    const semantic = {
      key: bindingKey,
      dataClassificationKey: "INTERNAL",
      entries: [{
        logicalRole: "PILOT_MESSAGING",
        capabilityKey: "messaging.notify",
        exactContractVersion: "1.0.0",
        environmentScope: "NON_PROD",
        classificationCeilingKey: "INTERNAL",
        profileRef: generated.profileRef,
        externalScope: capability.externalScope,
      }],
    };
    const contentHash = integrationConfigurationHash("project_integration_binding", {
      ...semantic,
      revisionId: "deterministic",
    }) as `sha256:${string}`;
    const integrationBindingRef = { id: bindingId, version: 1, contentHash };
    const existing = (await manager.query(
      "SELECT h.id,h.key,h.project_id,h.current_published_version,r.id AS revision_id,r.status,r.content,r.content_hash FROM project_integration_binding_headers h LEFT JOIN project_integration_binding_revisions r ON r.workspace_id=h.workspace_id AND r.project_id=h.project_id AND r.header_id=h.id AND r.version=1 WHERE h.workspace_id=$1 AND (h.id=$2 OR (h.project_id=$3 AND h.key=$4)) FOR UPDATE OF h",
      [scope.workspaceId, bindingId, scope.projectId, bindingKey],
    )) as { id: string; key: string; project_id: string; current_published_version: number; revision_id: string; status: string; content: Record<string, unknown>; content_hash: string }[];
    const bindingBasis = { ...authorizationBasis, kind: "PROJECT" };
    if (existing.length) {
      const row = existing[0]!;
      if (
        existing.length !== 1 || row.id !== bindingId || row.key !== bindingKey ||
        row.project_id !== scope.projectId || row.current_published_version !== 1 ||
        row.status !== "PUBLISHED" || row.content_hash !== contentHash ||
        row.content.id !== bindingId || row.content.revisionId !== row.revision_id ||
        row.content.workspaceId !== scope.workspaceId || row.content.projectId !== scope.projectId ||
        row.content.version !== 1 || row.content.createdBy !== actor ||
        pilotContentHash(row.content.authorizationBasis) !== pilotContentHash(bindingBasis) ||
        integrationConfigurationHash("project_integration_binding", row.content) !== contentHash
      ) throw new Error("DEV_MATTERMOST_PUBLICATION_CONFLICT");
      const reports = (await manager.query(
        "SELECT 1 FROM integration_validation_reports WHERE workspace_id=$1 AND project_id=$2 AND subject_kind='BINDING' AND subject_id=$3 AND subject_version=1 AND outcome='VALID' AND content_hash=$4",
        [scope.workspaceId, scope.projectId, bindingId, contentHash],
      )) as unknown[];
      const audits = (await manager.query(
        "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action='mattermost-binding.bootstrap'",
        [scope.workspaceId, scope.projectId],
      )) as { actor: { kind?: string; principalId?: string }; attributes: { ref?: unknown } }[];
      if (reports.length !== 1 || audits.length !== 1 || audits[0]!.actor.kind !== "SERVICE" ||
        audits[0]!.actor.principalId !== actor ||
        pilotContentHash(audits[0]!.attributes.ref) !== pilotContentHash(integrationBindingRef))
        throw new Error("DEV_MATTERMOST_PUBLICATION_CONFLICT");
    } else {
      const revisionId = randomUUID();
      const content = { ...semantic, id: bindingId, revisionId, workspaceId: scope.workspaceId,
        projectId: scope.projectId, version: 1,
        createdAt: new Date().toISOString(), createdBy: actor, authorizationBasis: bindingBasis };
      await manager.query(
        "INSERT INTO project_integration_binding_headers(id,workspace_id,project_id,key,current_published_version,row_version) VALUES($1,$2,$3,$4,1,1)",
        [bindingId, scope.workspaceId, scope.projectId, bindingKey],
      );
      await manager.query(
        "INSERT INTO project_integration_binding_revisions(id,workspace_id,project_id,header_id,version,status,content,content_hash,created_at) VALUES($1,$2,$3,$4,1,'PUBLISHED',$5,$6,clock_timestamp())",
        [revisionId, scope.workspaceId, scope.projectId, bindingId, JSON.stringify(content), contentHash],
      );
      await manager.query(
        "INSERT INTO integration_validation_reports(id,workspace_id,project_id,subject_kind,subject_id,subject_version,outcome,content_hash,report,created_at) VALUES($1,$2,$3,'BINDING',$4,1,'VALID',$5,$6,clock_timestamp())",
        [randomUUID(), scope.workspaceId, scope.projectId, bindingId, contentHash,
          JSON.stringify({ checks: [{ key: "dev-mattermost-fixed-scope", outcome: "PASS" }], actor: { kind: "SERVICE", principalId: actor }, demo: true })],
      );
      const correlation = randomUUID();
      await manager.query(
        "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'mattermost-binding.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
        [randomUUID(), scope.workspaceId, scope.projectId,
          { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" }, correlation, { ref: integrationBindingRef }],
      );
    }
    const document = {
      provider: "mattermost",
      projects: [{ projectId: scope.projectId, connectorKey: "mattermost.hermes-intake",
        endpoint: "https://mm.sberdevices.ru", integrationBindingRef,
        profileRef: generated.profileRef, connectionRef: generated.connectionRef }],
    };
    const ref = { id: "qa-mattermost-binding", version: 1, contentHash: pilotContentHash(document) as `sha256:${string}` };
    const heads = (await manager.query(
      "SELECT current_version,current_hash,state,kind FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
      [scope.workspaceId, ref.id],
    )) as { current_version: number; current_hash: string; state: string; kind: string }[];
    if (heads.length) {
      const head = heads[0]!;
      if (heads.length !== 1 || head.current_version !== 1 || head.current_hash !== ref.contentHash ||
        head.state !== "PUBLISHED" || head.kind !== "CONNECTOR_BINDING")
        throw new Error("DEV_MATTERMOST_PUBLICATION_CONFLICT");
      const current = await repository.current(manager, scope, ref, "CONNECTOR_BINDING");
      if (current.publishedBy !== actor || current.validUntil !== network.validUntil ||
        current.projectIds.length !== 1 || current.projectIds[0] !== scope.projectId ||
        pilotContentHash(current.document) !== ref.contentHash)
        throw new Error("DEV_MATTERMOST_PUBLICATION_CONFLICT");
      const audits = (await manager.query(
        "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action='mattermost-runtime-binding.bootstrap'",
        [scope.workspaceId, scope.projectId],
      )) as { actor: { kind?: string; principalId?: string }; attributes: { ref?: unknown } }[];
      if (audits.length !== 1 || audits[0]!.actor.kind !== "SERVICE" || audits[0]!.actor.principalId !== actor ||
        pilotContentHash(audits[0]!.attributes.ref) !== pilotContentHash(ref))
        throw new Error("DEV_MATTERMOST_PUBLICATION_CONFLICT");
    } else {
      const correlation = randomUUID();
      await repository.publish(manager, { schemaVersion: 1, workspaceId: scope.workspaceId,
        projectIds: [scope.projectId], kind: "CONNECTOR_BINDING", ref, document,
        publishedBy: actor, publishedAt: new Date().toISOString(), validUntil: network.validUntil,
        correlationId: correlation }, 0);
      await manager.query(
        "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'mattermost-runtime-binding.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
        [randomUUID(), scope.workspaceId, scope.projectId,
          { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" }, correlation, { ref }],
      );
    }
    return { connection: generated.connectionRef, profile: generated.profileRef,
      integrationBindingRef, ref, document, validUntil: network.validUntil };
  });
}
