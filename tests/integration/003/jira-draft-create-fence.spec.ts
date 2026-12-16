import { describe, expect, it } from "vitest";

import {
  createJiraDialect,
  type JiraEffectLookup,
  JiraHttpRequestCreatePort,
  JiraRequestCreateService,
  JiraRestClient,
  type RequestCreateObservation,
  type RequestCreatePort,
} from "../../../packages/connector-jira/src/index.ts";
import {
  JiraEffectRepository,
  PersistentJiraRequestCreatePort,
} from "../../../packages/connector-jira-persistence-typeorm/src/index.ts";
import { createPlatformDataSource } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/index.ts";
import {
  qaJiraLocalEntities,
  qaJiraLocalMigrations,
} from "../../../packages/runtime-composition/src/qa/composition.ts";

const draftId = "c1000000-0000-4000-8000-000000000001";
const otherDraftId = "c1000000-0000-4000-8000-000000000002";
const disconnectedDraftId = "c1000000-0000-4000-8000-000000000003";
const recoveredDraftId = "c1000000-0000-4000-8000-000000000004";
const historicalDraftId = "c1000000-0000-4000-8000-000000000005";
const missingOwnerDraftId = "c1000000-0000-4000-8000-000000000006";

class Provider implements RequestCreatePort {
  creates = 0;
  lookups = 0;
  visible = false;
  timeout = false;
  multiple = false;
  synchronizeLookups = false;
  private releaseLookups: (() => void) | undefined;
  private readonly lookupsReady = new Promise<void>((resolve) => {
    this.releaseLookups = resolve;
  });
  async lookup(): Promise<JiraEffectLookup> {
    this.lookups += 1;
    if (this.synchronizeLookups) {
      if (this.lookups === 2) this.releaseLookups?.();
      await this.lookupsReady;
    }
    if (this.multiple) return { state: "MULTIPLE", candidates: ["1", "2"] };
    return this.visible ? { state: "FOUND", externalEntityId: "1" } : { state: "PROVEN_ABSENT" };
  }
  async create(): Promise<{ externalEntityId: string }> {
    this.creates += 1;
    if (this.timeout) throw new Error("PROVIDER_TIMEOUT");
    return { externalEntityId: "1" };
  }
  async observe(externalEntityId: string): Promise<RequestCreateObservation> {
    return {
      externalEntityId,
      externalDisplayKey: "QA-1",
      externalRevisionToken: "1",
      authorityFieldsHash: "hash",
    };
  }
}

describe("durable Jira draft creation fence", () => {
  it("preserves custom-field lookup and writes when a draft id is supplied", async () => {
    const calls: { path: string; jql?: string; fields?: Record<string, unknown> }[] = [];
    const client = new JiraRestClient({
      baseUrl: "http://127.0.0.1:4010/",
      environment: "LOCAL",
      allowedOrigins: ["http://127.0.0.1:4010"],
      transport: async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { fields: Record<string, unknown> };
          calls.push({ path: url.pathname, fields: body.fields });
          return Response.json({ id: "10001" });
        }
        calls.push({ path: url.pathname, jql: url.searchParams.get("jql") ?? "" });
        return Response.json({ issues: [], total: 0, startAt: 0 });
      },
    });
    const port = new JiraHttpRequestCreatePort({
      client,
      dialect: createJiraDialect("jira-dc-9-v2"),
      projectId: "100",
      issueTypeId: "10001",
      markerFieldId: "customfield_10011",
      markerStrategy: "CUSTOM_FIELD",
    });
    expect(await port.lookup("effect-original", draftId)).toEqual({ state: "PROVEN_ABSENT" });
    await port.create({ fields: {}, marker: "effect-original", sourceDraftId: draftId });
    expect(calls[0]?.jql).toBe(
      'project = "100" AND issuetype = "10001" AND customfield_10011 = "effect-original"',
    );
    expect(calls[1]?.fields).toMatchObject({ customfield_10011: "effect-original" });
    expect(calls[1]?.fields).not.toHaveProperty("labels");
  });

  it("fences concurrent effects, unknown results and separate drafts", async () => {
    const postgres = await startPostgres();
    const source = createPlatformDataSource({
      url: postgres.url,
      entities: qaJiraLocalEntities,
      migrations: qaJiraLocalMigrations,
    });
    const second = createPlatformDataSource({
      url: postgres.url,
      entities: qaJiraLocalEntities,
      migrations: qaJiraLocalMigrations,
    });
    try {
      await source.initialize();
      await source.runMigrations({ transaction: "all" });
      await second.initialize();
      const repositories = [new JiraEffectRepository(source), new JiraEffectRepository(second)];
      const makeService = async (index: number, id: number, provider: Provider) => {
        const repository = repositories[index]!;
        const effectId = `draft-fence-effect-${id}`;
        const commandId = `d1000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
        await repository.ensure({
          id: commandId,
          commandId,
          effectId,
          connectionRef: { id: "connection", version: id },
          profileRef: { id: "profile", version: id },
          operation: "request.create",
          targetHash: `target-${id}`,
          payloadHash: `payload-${id}`,
          marker: effectId,
          now: new Date(),
        });
        const now = new Date();
        const claim = await repository.claim(
          effectId,
          `worker-${id}`,
          now,
          new Date(now.getTime() + 60_000),
        );
        return {
          effectId,
          claim,
          service: new JiraRequestCreateService(
            new PersistentJiraRequestCreatePort(provider, repository, claim),
          ),
        };
      };
      const provider = new Provider();
      provider.timeout = true;
      provider.synchronizeLookups = true;
      const first = await makeService(0, 1, provider);
      const secondEffect = await makeService(1, 2, provider);
      const execute = (item: typeof first, draft: string) =>
        item.service.execute({
          effectMarker: item.effectId,
          sourceDraftId: draft,
          fields: {},
          subEffects: [],
        });
      const results = await Promise.allSettled([
        execute(first, draftId),
        execute(secondEffect, draftId),
      ]);
      expect(provider.creates).toBe(1);
      provider.synchronizeLookups = false;
      expect(
        results.every(
          (result) => result.status === "rejected" || result.value.status === "AMBIGUOUS",
        ),
      ).toBe(true);
      expect(
        await source.query(
          "SELECT count(*)::int AS count FROM jira_draft_create_fences WHERE draft_id=$1",
          [draftId],
        ),
      ).toEqual([{ count: 1 }]);

      const recovery = await makeService(0, 3, provider);
      await new Promise((resolve) => {
        setTimeout(resolve, 30);
      });
      const lookupCount = provider.lookups;
      await expect(execute(recovery, draftId)).resolves.toMatchObject({ status: "AMBIGUOUS" });
      expect(provider.lookups).toBeGreaterThan(lookupCount);
      expect(provider.creates).toBe(1);

      provider.visible = true;
      const active = await makeService(1, 4, provider);
      await expect(execute(active, draftId)).resolves.toMatchObject({ status: "AMBIGUOUS" });
      await source.query(
        "UPDATE jira_effect_reconciliations SET lease_until=clock_timestamp()-interval '1 second' WHERE effect_id IN (SELECT owner_effect_id FROM jira_draft_create_fences WHERE draft_id=$1)",
        [draftId],
      );
      const fence = (await source.query(
        "SELECT owner_effect_id FROM jira_draft_create_fences WHERE draft_id=$1",
        [draftId],
      )) as { owner_effect_id: string }[];
      const ownerEffect = fence[0]!.owner_effect_id;
      const recoveredAt = new Date();
      const recoveredClaim = await repositories[0]!.claim(
        ownerEffect,
        "restarted-worker",
        recoveredAt,
        new Date(recoveredAt.getTime() + 60_000),
      );
      provider.visible = false;
      const ownerRecovery = new JiraRequestCreateService(
        new PersistentJiraRequestCreatePort(provider, repositories[0]!, recoveredClaim),
      );
      const previousLookups = provider.lookups;
      await expect(
        ownerRecovery.execute({
          effectMarker: ownerEffect,
          sourceDraftId: draftId,
          fields: {},
          subEffects: [],
        }),
      ).resolves.toMatchObject({ status: "AMBIGUOUS" });
      expect(provider.lookups).toBe(previousLookups + 1);
      expect(provider.creates).toBe(1);
      await source.query(
        "UPDATE jira_effect_reconciliations SET lease_until=clock_timestamp()-interval '1 second' WHERE effect_id=$1",
        [ownerEffect],
      );
      provider.visible = true;
      const found = await makeService(1, 7, provider);
      await expect(execute(found, draftId)).resolves.toMatchObject({
        status: "AMBIGUOUS",
      });
      provider.visible = false;
      provider.multiple = true;
      const multiple = await makeService(0, 5, provider);
      await expect(execute(multiple, otherDraftId)).resolves.toMatchObject({
        status: "AMBIGUOUS",
        reasonCode: "MARKER_MULTIPLE_MATCHES",
      });
      expect(provider.creates).toBe(1);
      provider.multiple = false;
      provider.timeout = false;
      const fresh = await makeService(1, 6, provider);
      await expect(
        repositories[1]!.markDraftCreateInProgress(
          { ...fresh.claim, token: "999" },
          otherDraftId,
          new Date(),
        ),
      ).rejects.toThrow("JIRA_EFFECT_FENCE_REJECTED");
      expect(await repositories[1]!.draftCreateStarted(otherDraftId)).toBe(false);
      await expect(execute(fresh, otherDraftId)).resolves.toMatchObject({
        status: "CONFIRMED",
        created: true,
      });
      expect(provider.creates).toBe(2);
      provider.visible = true;
      const alreadyConfirmed = await makeService(1, 10, provider);
      await expect(execute(alreadyConfirmed, otherDraftId)).resolves.toMatchObject({
        status: "CONFIRMED",
        created: false,
      });
      provider.visible = false;
      const disconnected = await makeService(0, 8, provider);
      await repositories[0]!.beginLookup(disconnected.claim, new Date());
      expect(
        await repositories[0]!.markDraftCreateInProgress(
          disconnected.claim,
          disconnectedDraftId,
          new Date(),
        ),
      ).toBe(true);
      await source.destroy();
      const afterDisconnect = await makeService(1, 9, provider);
      await expect(execute(afterDisconnect, disconnectedDraftId)).resolves.toMatchObject({
        status: "AMBIGUOUS",
      });
      expect(provider.creates).toBe(2);
      await source.initialize();
      provider.timeout = true;
      const lostResponse = await makeService(0, 11, provider);
      await expect(execute(lostResponse, recoveredDraftId)).rejects.toThrow("PROVIDER_TIMEOUT");
      await source.query(
        "UPDATE jira_effect_reconciliations SET lease_until=clock_timestamp()-interval '1 second' WHERE effect_id=$1",
        [lostResponse.effectId],
      );
      provider.visible = true;
      const retryTime = new Date();
      const retryClaim = await repositories[1]!.claim(
        lostResponse.effectId,
        "restarted-owner",
        retryTime,
        new Date(retryTime.getTime() + 60_000),
      );
      const retry = new JiraRequestCreateService(
        new PersistentJiraRequestCreatePort(provider, repositories[1]!, retryClaim),
      );
      await expect(
        retry.execute({
          effectMarker: lostResponse.effectId,
          sourceDraftId: recoveredDraftId,
          fields: {},
          subEffects: [],
        }),
      ).resolves.toMatchObject({ status: "CONFIRMED", created: false });
      expect(provider.creates).toBe(3);
      const workspaceId = "e1000000-0000-4000-8000-000000000001";
      const projectId = "e1000000-0000-4000-8000-000000000002";
      await source.query(
        "INSERT INTO workspaces(id,key,name,state) VALUES($1,'draft-test','Draft test','ACTIVE')",
        [workspaceId],
      );
      await source.query(
        "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'draft-test','Draft test','ACTIVE','INTERNAL')",
        [projectId, workspaceId],
      );
      for (const id of [12, 13]) {
        const historical = await makeService(0, id, provider);
        const commandId = `d1000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
        await source.query(
          `INSERT INTO connector_commands(id,workspace_id,project_id,actor,capability_key,capability_version,operation,target,payload,binding_ref,profile_ref,effect_idempotency_key,state,correlation_id,causation_id,created_at)
           VALUES($1,$2,$3,'{}','operational-work-item','1','request.create','{}',$4,'{}','{}',$5,'QUEUED',$1,$1,clock_timestamp())`,
          [
            commandId,
            workspaceId,
            projectId,
            JSON.stringify({ metadata: { source: { intakeDraftId: historicalDraftId } } }),
            historical.effectId,
          ],
        );
        await source.query(
          "UPDATE jira_effect_reconciliations SET invocation_started_at=clock_timestamp() WHERE effect_id=$1",
          [historical.effectId],
        );
      }
      provider.visible = false;
      const afterHistory = await makeService(1, 14, provider);
      await expect(execute(afterHistory, historicalDraftId)).resolves.toMatchObject({
        status: "AMBIGUOUS",
      });
      expect(provider.creates).toBe(3);
      provider.visible = true;
      const foundAfterHistory = await makeService(1, 15, provider);
      await expect(execute(foundAfterHistory, historicalDraftId)).resolves.toMatchObject({
        status: "AMBIGUOUS",
      });
      expect(provider.creates).toBe(3);
      await source.query(
        "INSERT INTO jira_draft_create_fences(draft_id,owner_effect_id,created_at) VALUES($1,'missing-effect',clock_timestamp())",
        [missingOwnerDraftId],
      );
      const missingOwner = await makeService(0, 16, provider);
      await expect(execute(missingOwner, missingOwnerDraftId)).resolves.toMatchObject({
        status: "AMBIGUOUS",
      });
      expect(provider.creates).toBe(3);
      await source.undoLastMigration({ transaction: "all" });
      expect(
        await source.query("SELECT to_regclass('public.jira_draft_create_fences') AS name"),
      ).toEqual([{ name: null }]);
      expect(
        await source.query(
          "SELECT version FROM platform_schema_versions WHERE namespace='connector:jira'",
        ),
      ).toEqual([{ version: 3050 }]);
      await source.runMigrations({ transaction: "all" });
    } finally {
      if (second.isInitialized) await second.destroy();
      if (source.isInitialized) await source.destroy();
      await postgres.stop();
    }
  }, 120_000);
});
