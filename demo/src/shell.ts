// Shared helpers for shelling out to the `stellar` CLI from a demo script.
// Used by both compare.ts and redundancy.ts.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "../../..");
export const EXPLORER = "https://stellar.expert/explorer/testnet";

// The stellar CLI writes its event log (where effective_at_ledger and amount
// live) to stderr, and the plain return value to stdout -- so both streams
// must be captured and merged, not just stdout.
export function sh(cmd: string, args: string[], cwd?: string): string {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  const combined = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (status ${result.status}):\n${combined}`);
  }
  return combined.trim();
}

export function invoke(args: string[]): string {
  try {
    return sh("stellar", ["contract", "invoke", ...args]);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

export function sign(seed: string, hexBytes: string): string {
  return sh("node", [path.join(ROOT, "scripts/sign-commitment.mjs"), seed, hexBytes]);
}

export function txHash(out: string): string {
  const match = out.match(/Signing transaction: ([0-9a-f]+)/);
  if (!match) throw new Error(`no transaction hash in output:\n${out}`);
  return match[1];
}

export function prepareCommitment(channelId: string, payerAlias: string, amount: bigint): string {
  return invoke(["--id", channelId, "--source-account", payerAlias, "--network", "testnet", "--send=no", "--", "prepare_commitment", "--amount", String(amount)]).replace(/"/g, "");
}

export function closeStart(channelId: string, payerAlias: string): { tx: string; effectiveLedger: number } {
  const out = invoke(["--id", channelId, "--source-account", payerAlias, "--network", "testnet", "--", "close_start"]);
  const ledgerMatch = out.match(/effective_at_ledger: (\d+)/);
  if (!ledgerMatch) throw new Error(`no effective_at_ledger in output:\n${out}`);
  return { tx: txHash(out), effectiveLedger: Number(ledgerMatch[1]) };
}

export function refund(channelId: string, payerAlias: string): { tx: string; amount: bigint } {
  const out = invoke(["--id", channelId, "--source-account", payerAlias, "--network", "testnet", "--", "refund"]);
  const amountMatch = out.match(/amount: "(\d+)"/);
  if (!amountMatch) throw new Error(`no amount in refund output:\n${out}`);
  return { tx: txHash(out), amount: BigInt(amountMatch[1]) };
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
