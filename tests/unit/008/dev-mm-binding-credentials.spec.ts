import { describe, expect, it } from "vitest";

import {
  createDevMmBindingCredentials,
  devMmBindingVerifiers,
  verifyDevMmBindingCredentials,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-binding-credentials.ts";

describe("dev Mattermost binding credentials", () => {
  it("generates a high-entropy token and separate eight-digit code", () => {
    const first = createDevMmBindingCredentials();
    const second = createDevMmBindingCredentials();
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(first.code).toMatch(/^[0-9]{8}$/u);
    expect(first.token).not.toBe(second.token);
    const stored = devMmBindingVerifiers(first.token, first.code)!;
    expect(stored.tokenHash).toHaveLength(32);
    expect(stored.codeVerifier).toHaveLength(32);
    expect(
      verifyDevMmBindingCredentials(first.token, first.code, stored.tokenHash, stored.codeVerifier),
    ).toBe(true);
    expect(
      verifyDevMmBindingCredentials(second.token, first.code, stored.tokenHash, stored.codeVerifier),
    ).toBe(false);
    expect(
      verifyDevMmBindingCredentials(
        first.token,
        first.code === "00000000" ? "00000001" : "00000000",
        stored.tokenHash,
        stored.codeVerifier,
      ),
    ).toBe(false);
  });

  it("rejects malformed credentials and malformed stored verifiers", () => {
    const { token, code } = createDevMmBindingCredentials();
    const stored = devMmBindingVerifiers(token, code)!;
    expect(devMmBindingVerifiers(`${token}=`, code)).toBeNull();
    expect(devMmBindingVerifiers(token, "1234567a")).toBeNull();
    expect(verifyDevMmBindingCredentials(token, code, Buffer.alloc(31), stored.codeVerifier)).toBe(
      false,
    );
    expect(verifyDevMmBindingCredentials(token, code, stored.tokenHash, Buffer.alloc(33))).toBe(
      false,
    );
  });
});
