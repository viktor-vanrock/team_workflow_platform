import type { DataSource } from "typeorm";

import { assertExactRevisionRef, type ExactRevisionRef } from "@awp/platform-core";

import { integrationConfigurationHash } from "../onboarding/configuration-hash.ts";
import { readDevMmCreateTarget } from "./dev-mm-create-target.ts";

export async function loadDevMmCreatePublishedTarget(input: {
  source: Pick<DataSource, "query">;
  workspaceId: string;
  profileRef: ExactRevisionRef;
  mappingRef: ExactRevisionRef;
  lock?: boolean;
}) {
  const invalid = () => new Error("DEV_MM_CREATE_PUBLICATION_INVALID");
  try {
    assertExactRevisionRef(input.profileRef);
    assertExactRevisionRef(input.mappingRef);
  } catch {
    throw invalid();
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.workspaceId))
    throw invalid();
  const rows = await input.source.query(`SELECT p.content AS profile, m.content AS mapping
    FROM connector_profile_headers ph
    JOIN connector_profile_revisions p ON p.workspace_id=ph.workspace_id AND p.header_id=ph.id
      AND p.version=ph.current_published_version
    JOIN connector_mapping_headers mh ON mh.workspace_id=ph.workspace_id AND mh.id=$5
    JOIN connector_mapping_revisions m ON m.workspace_id=mh.workspace_id AND m.header_id=mh.id
      AND m.version=mh.current_published_version
    WHERE ph.workspace_id=$1 AND ph.id=$2 AND p.version=$3 AND p.content_hash=$4 AND p.status='PUBLISHED'
      AND m.version=$6 AND m.content_hash=$7 AND m.status='PUBLISHED'
    ${input.lock ? "FOR SHARE OF ph,mh" : ""}`,
  [input.workspaceId, input.profileRef.id, input.profileRef.version, input.profileRef.contentHash,
    input.mappingRef.id, input.mappingRef.version, input.mappingRef.contentHash]) as
    { profile: Record<string, unknown>; mapping: Record<string, unknown> }[];
  if (rows.length !== 1 || !rows[0]?.profile || !rows[0]?.mapping) throw invalid();
  const { profile, mapping } = rows[0];
  const ref = profile.mappingRef as ExactRevisionRef | undefined;
  if (!ref || ref.id !== input.mappingRef.id || ref.version !== input.mappingRef.version ||
    ref.contentHash !== input.mappingRef.contentHash ||
    integrationConfigurationHash("connector_profile", profile) !== input.profileRef.contentHash ||
    integrationConfigurationHash("connector_mapping", mapping) !== input.mappingRef.contentHash)
    throw invalid();
  return readDevMmCreateTarget({ profile, mapping });
}
