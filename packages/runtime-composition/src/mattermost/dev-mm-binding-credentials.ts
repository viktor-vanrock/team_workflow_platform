import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const codePattern = /^[0-9]{8}$/u;

function tokenBytes(token: string): Buffer | null {
  if (!tokenPattern.test(token)) return null;
  const decoded = Buffer.from(token, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === token ? decoded : null;
}

export function createDevMmBindingCredentials(): { token: string; code: string } {
  return {
    token: randomBytes(32).toString("base64url"),
    code: randomInt(100_000_000).toString().padStart(8, "0"),
  };
}

export function devMmBindingVerifiers(
  token: string,
  code: string,
): { tokenHash: Buffer; codeVerifier: Buffer } | null {
  const key = tokenBytes(token);
  if (!key || !codePattern.test(code)) return null;
  return {
    tokenHash: createHash("sha256").update(key).digest(),
    codeVerifier: createHmac("sha256", key).update("awp-dev-mm-binding-code\0").update(code).digest(),
  };
}

export function verifyDevMmBindingCredentials(
  token: string,
  code: string,
  expectedTokenHash: Buffer,
  expectedCodeVerifier: Buffer,
): boolean {
  const actual = devMmBindingVerifiers(token, code);
  if (!actual || expectedTokenHash.length !== 32 || expectedCodeVerifier.length !== 32) return false;
  const tokenMatches = timingSafeEqual(actual.tokenHash, expectedTokenHash);
  const codeMatches = timingSafeEqual(actual.codeVerifier, expectedCodeVerifier);
  return tokenMatches && codeMatches;
}
