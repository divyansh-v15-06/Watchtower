// M4: the one-command demo. Two channels, same payer behaviour on both: the
// payee's server accepts a payment, then the payer closes while the payee's
// application is down. One recipient is a plain account; the other is a
// payee vault with a real tower already running. Same outage, different
// outcome -- that's the whole pitch.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { patchGetLatestLedger } from "@lookout/tower";
import { buildChannelWasm, deployChannel, deployPlainChannel } from "./deploy.js";

patchGetLatestLedger();

const ROOT = path.resolve(fileURLToPath(import.meta.url), "../../..");
const DEPOSIT = 500_000_000n; // 50 XLM
const COMMIT_AMOUNT = 300_000_000n; // 30 XLM the payee actually earned
const WAITING_PERIOD = 60; // ledgers, ~5 minutes on testnet
const FEE_BPS = 500;
const TOWER_PORT = 8795;
const EXPLORER = "https://stellar.expert/explorer/testnet";

// The stellar CLI writes its event log (where effective_at_ledger and amount
// live) to stderr, and the plain return value to stdout -- so both streams
// must be captured and merged, not just stdout.
function sh(cmd: string, args: string[], cwd?: string): string {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  const combined = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (status ${result.status}):\n${combined}`);
  }
  return combined.trim();
}

function invoke(args: string[]): string {
  try {
    return sh("stellar", ["contract", "invoke", ...args]);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

function sign(seed: string, hexBytes: string): string {
  return sh("node", [path.join(ROOT, "scripts/sign-commitment.mjs"), seed, hexBytes]);
}

function txHash(out: string): string {
  const match = out.match(/Signing transaction: ([0-9a-f]+)/);
  if (!match) throw new Error(`no transaction hash in output:\n${out}`);
  return match[1];
}

function prepareCommitment(channelId: string, payerAlias: string, amount: bigint): string {
  return invoke(["--id", channelId, "--source-account", payerAlias, "--network", "testnet", "--send=no", "--", "prepare_commitment", "--amount", String(amount)]).replace(/"/g, "");
}

function closeStart(channelId: string, payerAlias: string): { tx: string; effectiveLedger: number } {
  const out = invoke(["--id", channelId, "--source-account", payerAlias, "--network", "testnet", "--", "close_start"]);
  const ledgerMatch = out.match(/effective_at_ledger: (\d+)/);
  if (!ledgerMatch) throw new Error(`no effective_at_ledger in output:\n${out}`);
  return { tx: txHash(out), effectiveLedger: Number(ledgerMatch[1]) };
}

function refund(channelId: string, payerAlias: string): { tx: string; amount: bigint } {
  const out = invoke(["--id", channelId, "--source-account", payerAlias, "--network", "testnet", "--", "refund"]);
  const amountMatch = out.match(/amount: "(\d+)"/);
  if (!amountMatch) throw new Error(`no amount in refund output:\n${out}`);
  return { tx: txHash(out), amount: BigInt(amountMatch[1]) };
}

async function currentLedger(): Promise<number> {
  const res = await fetch("https://soroban-testnet.stellar.org/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
  });
  const body = (await res.json()) as { result?: { sequence: number } };
  if (!body.result) throw new Error(`getLatestLedger failed: ${JSON.stringify(body)}`);
  return body.result.sequence;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLedger(target: number): Promise<void> {
  while (true) {
    const current = await currentLedger().catch(() => 0);
    if (current >= target) return;
    await sleep(10_000);
  }
}

async function waitForRescue(channelId: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = (await (await fetch(`http://127.0.0.1:${TOWER_PORT}/channels/${channelId}`)).json()) as {
      lastRescue: { status: string; txHash: string | null } | null;
    };
    if (row.lastRescue?.status === "confirmed") return;
    await sleep(2000);
  }
  throw new Error(`tower never confirmed a rescue for ${channelId} within ${timeoutMs}ms`);
}

async function main(): Promise<void> {
  console.log("== Setting up two channels with identical terms ==");
  console.log(`Deposit: ${DEPOSIT} stroops. Payee earns ${COMMIT_AMOUNT} stroops before going offline.\n`);

  const wasm = buildChannelWasm();
  let plain: ReturnType<typeof deployPlainChannel>;
  let vaulted: Awaited<ReturnType<typeof deployChannel>>;
  try {
    console.log("-- Channel A: an ordinary recipient (today's common setup) --");
    plain = deployPlainChannel({ deposit: DEPOSIT, waitingPeriod: WAITING_PERIOD, feeBps: 0 }, wasm.wasmPath);
    console.log(`channel=${plain.channelId} recipient=${plain.recipientAddr}\n`);
  } finally {
    wasm.cleanup();
  }

  console.log("-- Channel B: a payee vault, watched by a real tower --");
  vaulted = deployChannel({ deposit: DEPOSIT, waitingPeriod: WAITING_PERIOD, feeBps: FEE_BPS });
  console.log(`channel=${vaulted.channelId} vault=${vaulted.vaultId}\n`);

  console.log("== Starting the tower for channel B ==");
  const towerDbPath = path.join(ROOT, `demo-compare-tower-${vaulted.runId}.sqlite`);
  const tower: ChildProcess = spawn(
    process.execPath,
    ["--no-warnings", path.join(ROOT, "packages/tower/dist/cli.js")],
    {
      env: {
        ...process.env,
        LOOKOUT_KEEPER_SECRET: vaulted.keeperSecret,
        LOOKOUT_NETWORK: "testnet",
        LOOKOUT_PORT: String(TOWER_PORT),
        LOOKOUT_DB_PATH: towerDbPath,
        LOOKOUT_POLL_INTERVAL_MS: "5000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  process.on("exit", () => tower.kill("SIGTERM"));
  tower.stdout?.on("data", (chunk) => process.stdout.write(`[tower] ${chunk}`));
  tower.stderr?.on("data", (chunk) => process.stderr.write(`[tower] ${chunk}`));
  for (let i = 0; i < 30; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${TOWER_PORT}/health`)).ok) break;
    } catch {
      // not up yet
    }
    await sleep(300);
  }
  await fetch(`http://127.0.0.1:${TOWER_PORT}/channels`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channel: vaulted.channelId, vault: vaulted.vaultId }),
  });
  console.log(`Live status: http://127.0.0.1:${TOWER_PORT}/status?channel=${vaulted.channelId}\n`);

  console.log("\n== Both payees accept a payment, same amount, same terms ==");
  const bytesA = prepareCommitment(plain.channelId, `${plain.runId}-payer`, COMMIT_AMOUNT);
  const sigA = sign(plain.commitmentSecret, bytesA);
  console.log(`Channel A: signed a commitment for ${COMMIT_AMOUNT} stroops (held by the payee's own app -- see below).`);

  const bytesB = prepareCommitment(vaulted.channelId, `${vaulted.runId}-payer`, COMMIT_AMOUNT);
  const sigB = sign(vaulted.commitmentSecret, bytesB);
  const pushRes = await fetch(`http://127.0.0.1:${TOWER_PORT}/commitments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channel: vaulted.channelId, amount: String(COMMIT_AMOUNT), signature: sigB }),
  });
  if (!pushRes.ok) throw new Error(`tower rejected the commitment: ${pushRes.status} ${await pushRes.text()}`);
  console.log(`Channel B: signed the same commitment; the plugin (simulated here) already forwarded it to the tower.`);

  console.log("\n== The payees' application servers go offline right now ==");
  console.log("Channel A: the voucher for 300000000 stroops only ever existed on the payee's own server. It's gone.");
  console.log("Channel B: the tower already has it, and the tower is a separate process -- it doesn't care.\n");

  console.log("== The payer closes both channels while the payees are unreachable ==");
  const closeA = closeStart(plain.channelId, `${plain.runId}-payer`);
  console.log(`Channel A close_start: ${EXPLORER}/tx/${closeA.tx}`);
  const closeB = closeStart(vaulted.channelId, `${vaulted.runId}-payer`);
  console.log(`Channel B close_start: ${EXPLORER}/tx/${closeB.tx}`);

  console.log("\n== Waiting for the tower to rescue channel B on its own ==");
  await waitForRescue(vaulted.channelId);
  const rescuedRow = (await (await fetch(`http://127.0.0.1:${TOWER_PORT}/channels/${vaulted.channelId}`)).json()) as {
    lastRescue: { txHash: string };
  };
  console.log(`Channel B rescue (automatic, no human involved): ${EXPLORER}/tx/${rescuedRow.lastRescue.txHash}`);

  console.log("\n== Waiting for both waiting periods to lapse ==");
  await waitForLedger(Math.max(closeA.effectiveLedger, closeB.effectiveLedger));

  console.log("\n== Payer takes back whatever was never settled ==");
  const refundA = refund(plain.channelId, `${plain.runId}-payer`);
  console.log(`Channel A refund: ${EXPLORER}/tx/${refundA.tx} -- payer got back ${refundA.amount} stroops`);
  const refundB = refund(vaulted.channelId, `${vaulted.runId}-payer`);
  console.log(`Channel B refund: ${EXPLORER}/tx/${refundB.tx} -- payer got back ${refundB.amount} stroops`);

  const lostA = COMMIT_AMOUNT;
  const keeperFee = (COMMIT_AMOUNT * BigInt(FEE_BPS)) / 10_000n;
  const keptB = COMMIT_AMOUNT - keeperFee;

  console.log("\n================ RESULT ================");
  console.log(`Channel A (ordinary recipient): earned ${COMMIT_AMOUNT}, received 0. Lost ${lostA} stroops, forever.`);
  console.log(`Channel B (payee vault + tower): earned ${COMMIT_AMOUNT}, received ${keptB} (after a ${FEE_BPS / 100}% keeper fee).`);
  console.log("==========================================\n");

  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
