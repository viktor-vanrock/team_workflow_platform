import { afterEach, describe, expect, it, vi } from "vitest";

import {
  devRuntimeBootstrapStep,
  devRuntimeBootstrapSteps,
} from "../../../tools/deploy/dev-runtime-bootstrap.mts";

describe("runtime bootstrap step diagnostics", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(devRuntimeBootstrapSteps)(
    "reports %s and rethrows without exposing the error",
    async (step) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const error = new Error("private error text and secret");
      await expect(
        devRuntimeBootstrapStep(step, () => {
          throw error;
        }),
      ).rejects.toBe(error);
      expect(log).toHaveBeenCalledExactlyOnceWith(
        `DEV_RUNTIME_BOOTSTRAP_STEP step=${step} code=OTHER errorClass=Error`,
      );
    },
  );

  it("allows only known codes and identifies error classes", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const known = Object.assign(new TypeError("secret"), { code: "23505" });
    await expect(devRuntimeBootstrapStep("QA_POLICIES", () => Promise.reject(known))).rejects.toBe(
      known,
    );
    expect(log).toHaveBeenLastCalledWith(
      "DEV_RUNTIME_BOOTSTRAP_STEP step=QA_POLICIES code=23505 errorClass=TypeError",
    );
    const unknown = Object.assign(new RangeError("secret"), { code: "PRIVATE_CODE" });
    await expect(
      devRuntimeBootstrapStep("QA_POLICIES", () => {
        throw unknown;
      }),
    ).rejects.toBe(unknown);
    expect(log).toHaveBeenLastCalledWith(
      "DEV_RUNTIME_BOOTSTRAP_STEP step=QA_POLICIES code=OTHER errorClass=RangeError",
    );
    const message = new SyntaxError("DEV_QA_POLICY_CONFLICT");
    await expect(
      devRuntimeBootstrapStep("QA_POLICIES", () => {
        throw message;
      }),
    ).rejects.toBe(message);
    expect(log).toHaveBeenLastCalledWith(
      "DEV_RUNTIME_BOOTSTRAP_STEP step=QA_POLICIES code=DEV_QA_POLICY_CONFLICT errorClass=SyntaxError",
    );
    const rejectWithText = vi.fn().mockRejectedValue("secret");
    await expect(devRuntimeBootstrapStep("QA_POLICIES", rejectWithText)).rejects.toBe("secret");
    expect(log).toHaveBeenLastCalledWith(
      "DEV_RUNTIME_BOOTSTRAP_STEP step=QA_POLICIES code=OTHER errorClass=OTHER",
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret");
  });
});
