import { createHash } from "node:crypto";

export type DevMmDialogueChoice = {
  bindingId: string;
  connectionId: string;
  loginDigest: string;
};

export function devMmDialogueLoginDigest(connectionId: string, login: string): string {
  return `sha256:${createHash("sha256").update(JSON.stringify([connectionId, login])).digest("hex")}`;
}
