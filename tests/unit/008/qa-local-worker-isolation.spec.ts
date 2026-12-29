import { expect, it, vi } from "vitest";

import { TypeOrmJiraAuthoritativeReadOutboxRepository } from "../../../packages/connector-jira-persistence-typeorm/src/index.ts";
import { TypeOrmCommandDeliveryStore } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { JiraBoundRefreshScheduler } from "../../../packages/runtime-composition/src/jira/bound-refresh-scheduler.ts";
import { createQaJiraLocalWorkerSteps } from "../../../packages/runtime-composition/src/jira/qa-worker-steps.ts";

it("keeps local dispatch and recovery away from Mattermost commands", async () => {
  const claim = vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "claim").mockResolvedValue([]);
  const recover = vi
    .spyOn(TypeOrmCommandDeliveryStore.prototype, "recoverExpired")
    .mockResolvedValue([]);
  const reads = vi
    .spyOn(TypeOrmJiraAuthoritativeReadOutboxRepository.prototype, "recoverExpired")
    .mockResolvedValue(0);
  const schedule = vi.spyOn(JiraBoundRefreshScheduler.prototype, "run").mockResolvedValue(0);
  try {
    const worker = createQaJiraLocalWorkerSteps(
      {} as never,
      {
        composition: "qa-jira-local",
        mockHubUrl: "http://mock-hub:4010",
      } as never,
    );
    await worker.dispatcher.run();
    await worker.recovery.run();
    const filter = { mattermostCreateSource: "EXCLUDE", mattermostAssignSource: "EXCLUDE" };
    expect(claim).toHaveBeenCalledWith(
      expect.any(Date),
      expect.any(Date),
      20,
      ["operational-work-item"],
      filter,
    );
    expect(recover).toHaveBeenCalledWith(expect.any(Date), 50, filter);
  } finally {
    claim.mockRestore();
    recover.mockRestore();
    reads.mockRestore();
    schedule.mockRestore();
  }
});
