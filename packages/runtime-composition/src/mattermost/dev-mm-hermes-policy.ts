import { pilotContentHash } from "@awp/platform-core";

export function devMmHermesNetworkPolicy(validUntil: string) {
  const document = {
    mode: "DEV_HERMES" as const,
    validUntil,
    deadlineMs: 23000,
    maximumRequestBytes: 16384,
    maximumResponseBytes: 16384,
    endpoints: [{
      origin: "http://hermes:3020",
      addressRanges: ["10.203.158.199/32"],
      routes: [{ path: "/v1/dev/mm-classify", match: "EXACT" as const, methods: ["POST"], queryKeys: [] }],
    }],
  };
  return { document, ref: { id: "dev-mm-hermes-network", version: 1, contentHash: pilotContentHash(document) as `sha256:${string}` } };
}

export function devMmHermesChatNetworkPolicy(validUntil: string) {
  const classifier = devMmHermesNetworkPolicy(validUntil).document;
  const document = {
    ...classifier,
    endpoints: [{
      ...classifier.endpoints[0]!,
      routes: [{ path: "/v1/dev/mm-chat", match: "EXACT" as const, methods: ["POST"], queryKeys: [] }],
    }],
  };
  return { document, ref: { id: "dev-mm-hermes-chat-network", version: 1, contentHash: pilotContentHash(document) as `sha256:${string}` } };
}
