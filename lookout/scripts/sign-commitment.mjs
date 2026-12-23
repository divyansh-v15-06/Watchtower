#!/usr/bin/env node
// Signs the bytes a channel's `prepare_commitment` returns, offline, with a
// raw ed25519 secret seed. Used by testnet-rescue.sh; not something the tower
// or plugin needs, since the payer signs commitments independently of both.
import { StrKey } from "@stellar/stellar-sdk";
import { sign as ed25519Sign } from "node:crypto";

const [seedStrkey, bytesHex] = process.argv.slice(2);
if (!seedStrkey || !bytesHex) {
  console.error("usage: sign-commitment.mjs <S...secret-seed> <hex-bytes-to-sign>");
  process.exit(1);
}

const rawSeed = StrKey.decodeEd25519SecretSeed(seedStrkey);
// Node's ed25519 private key needs PKCS8 DER wrapping; this prefix is fixed
// for Ed25519 and the same for every key.
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const { createPrivateKey } = await import("node:crypto");
const privateKey = createPrivateKey({
  key: Buffer.concat([PKCS8_PREFIX, rawSeed]),
  format: "der",
  type: "pkcs8",
});

const signature = ed25519Sign(null, Buffer.from(bytesHex, "hex"), privateKey);
process.stdout.write(signature.toString("hex"));
