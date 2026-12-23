import { createPublicKey, verify as cryptoVerify } from "node:crypto";

// DER prefix for an SPKI-wrapped raw 32-byte Ed25519 public key
// (fixed OID for Ed25519, always 12 bytes, same for every key).
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Verifies a 64-byte Ed25519 signature over `message` using a raw 32-byte
 * public key, the form Soroban's `BytesN<32>` commitment keys come in.
 */
export function verifyEd25519(
  publicKeyRaw: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKeyRaw.length !== 32 || signature.length !== 64) return false;
  const keyObject = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, publicKeyRaw]),
    format: "der",
    type: "spki",
  });
  try {
    return cryptoVerify(null, Buffer.from(message), keyObject, Buffer.from(signature));
  } catch {
    return false;
  }
}
