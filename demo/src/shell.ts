// Shared helpers for compare.ts and redundancy.ts. Chain reads and payer
// actions go straight through @stellar/stellar-sdk (see sdk.ts and
// RpcChain); the only thing still shelled out is the local, offline
// ed25519 commitment signer in scripts/sign-commitment.mjs.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { RpcChain } from "@lookout/tower";
import { invokeSigned } from "./sdk.js";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "../../..");
export const EXPLORER = "https://stellar.expert/explorer/testnet";

// Never used to sign anything -- prepareCommitmentBytes and getChannelState
// only simulate/read, so RpcChain's required `keeper` is a throwaway here.
const DUMMY_KEYPAIR = Keypair.random();

export function sh(cmd: string, args: string[], cwd?: string): string {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  const combined = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (status ${result.status}):\n${combined}`);
  }
  return combined.trim();
}

export function sign(seed: string, hexBytes: string): string {
  return sh("node", [path.join(ROOT, "scripts/sign-commitment.mjs"), seed, hexBytes]);
}

export async function prepareCommitment(channelId: string, amount: bigint): Promise<string> {
  const chain = new RpcChain({ network: "testnet", keeper: DUMMY_KEYPAIR });
  const bytes = await chain.prepareCommitmentBytes(channelId, amount);
  return bytes.toString("hex");
}

export async function closeStart(channelId: string, payerSecret: string): Promise<{ tx: string; effectiveLedger: number }> {
  const payer = Keypair.fromSecret(payerSecret);
  const { hash } = await invokeSigned(channelId, payer, "close_start");
  const chain = new RpcChain({ network: "testnet", keeper: DUMMY_KEYPAIR });
  const state = await chain.getChannelState(channelId);
  if (state.closeEffectiveAtLedger == null) {
    throw new Error(`close_start on ${channelId}: closeEffectiveAtLedger still null after submission`);
  }
  return { tx: hash, effectiveLedger: state.closeEffectiveAtLedger };
}

export async function refund(channelId: string, payerSecret: string): Promise<{ tx: string; amount: bigint }> {
  const payer = Keypair.fromSecret(payerSecret);
  const chain = new RpcChain({ network: "testnet", keeper: DUMMY_KEYPAIR });
  // refund() pays out the channel's entire remaining balance, so the balance
  // right before the call is exactly the amount the payer is about to get.
  const amount = (await chain.getChannelState(channelId)).balance;
  const { hash } = await invokeSigned(channelId, payer, "refund");
  return { tx: hash, amount };
}

export async function currentLedger(): Promise<number> {
  const res = await fetch("https://soroban-testnet.stellar.org/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
  });
  const body = (await res.json()) as { result?: { sequence: number } };
  if (!body.result) throw new Error(`getLatestLedger failed: ${JSON.stringify(body)}`);
  return body.result.sequence;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForLedger(target: number): Promise<void> {
  while (true) {
    const current = await currentLedger().catch(() => 0);
    if (current >= target) return;
    await sleep(10_000);
  }
}

export async function waitForRescue(towerPort: number, channelId: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = (await (await fetch(`http://127.0.0.1:${towerPort}/channels/${channelId}`)).json()) as {
      lastRescue: { status: string; txHash: string | null } | null;
    };
    if (row.lastRescue?.status === "confirmed") return;
    await sleep(2000);
  }
  throw new Error(`tower on port ${towerPort} never confirmed a rescue for ${channelId} within ${timeoutMs}ms`);
}
