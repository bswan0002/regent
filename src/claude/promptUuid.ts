/**
 * The `uuid` regent gives a Claude prompt: a UUIDv5 (RFC 9562) of its delivery id. Claude Code
 * writes it to the transcript as the user row's `uuid`, so a restarted daemon can rebuild it from
 * the delivery id alone and look for the prompt there (ADR-0017).
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous SHA-1, as UUIDv5 defines it.
import * as NodeCrypto from "node:crypto";

/** regent's own namespace for prompt uuids. Changing it orphans every recorded prompt. */
const NAMESPACE = Buffer.from("9fadfc27c640433a906a51fa4263f5dc", "hex");

export const claudePromptUuid = (deliveryId: string): string => {
  const hash = NodeCrypto.createHash("sha1").update(NAMESPACE).update(deliveryId).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
