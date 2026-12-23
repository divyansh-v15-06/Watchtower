import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyEd25519 } from "../src/crypto.js";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function freshKeypair(): { publicKeyRaw: Buffer; privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"] } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  return { publicKeyRaw: Buffer.from(spki.subarray(ED25519_SPKI_PREFIX.length)), privateKey };
}

describe("verifyEd25519", () => {
  it("accepts a genuine signature", () => {
    const { publicKeyRaw, privateKey } = freshKeypair();
    const message = Buffer.from("hello lookout");
    const signature = cryptoSign(null, message, privateKey);
    expect(verifyEd25519(publicKeyRaw, message, signature)).toBe(true);
  });

  it("rejects a tampered message", () => {
    const { publicKeyRaw, privateKey } = freshKeypair();
    const signature = cryptoSign(null, Buffer.from("original"), privateKey);
    expect(verifyEd25519(publicKeyRaw, Buffer.from("tampered"), signature)).toBe(false);
  });

  it("rejects a signature from the wrong key", () => {
    const a = freshKeypair();
    const b = freshKeypair();
    const message = Buffer.from("hello lookout");
    const signature = cryptoSign(null, message, a.privateKey);
    expect(verifyEd25519(b.publicKeyRaw, message, signature)).toBe(false);
  });

  it("rejects malformed inputs instead of throwing", () => {
    const { publicKeyRaw } = freshKeypair();
    expect(verifyEd25519(publicKeyRaw, Buffer.from("x"), Buffer.alloc(3))).toBe(false);
    expect(verifyEd25519(Buffer.alloc(10), Buffer.from("x"), Buffer.alloc(64))).toBe(false);
  });
});
