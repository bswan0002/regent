// @effect-diagnostics nodeBuiltinImport:off -- hashToken is a synchronous SHA-256, as Engine's payloadHash is; Effect's Digest is an async service.
/**
 * A launch's token: the credential each headless launch gets in its env, with which its hooks
 * and adapter prove they belong to the lease holder (amendment 4 of #1). t3code issues a random
 * 32-byte token per provider session and stores only its hash
 * (`apps/server/src/mcp/McpSessionRegistry.ts:122-221`, commit 73c1866); regent does the same.
 */
import * as NodeCrypto from "node:crypto";
import * as SecureRandom from "effect/crypto/SecureRandom";

export const newToken = (): string =>
  Buffer.from(SecureRandom.randomBytesUnsafe(32)).toString("hex");

/** How a token is recorded on the lease. */
export const hashToken = (token: string): string =>
  NodeCrypto.createHash("sha256").update(token).digest("hex");
