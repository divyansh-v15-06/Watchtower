// A keeper can fail to act -- that's stated plainly in the README's trust
// model. This demo proves the fix is real: the vault already supports more
// than one approved keeper (contracts/payee-vault/src/test.rs proves it at
// the contract level), so here two independent towers, each with its own
// keeper, watch the same channel. One tower is killed before the payer ever
// closes. The other, with no coordination and no knowledge the first is
// gone, rescues anyway.
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { patchGetLatestLedger } from "@lookout/tower";
import { approveExtraKeeper, buildChannelWasm, deployChannel } from "./deploy.js";
import { EXPLORER, closeStart, prepareCommitment, refund, sign, sleep, waitForLedger, waitForRescue } from "./shell.js";

patchGetLatestLedger();

const ROOT = path.resolve(fileURLToPath(import.meta.url), "../../..");
const DEPOSIT = 500_000_000n; // 50 XLM
const COMMIT_AMOUNT = 300_000_000n; // 30 XLM the payee actually earned
const WAITING_PERIOD = 60; // ledgers, ~5 minutes on testnet
const FEE_BPS = 500;
const TOWER_A_PORT = 8796;
const TOWER_B_PORT = 8797;

function startTower(label: string, port: number, keeperSecret: string, dbPath: string): ChildProcess {
  const tower = spawn(process.execPath, ["--no-warnings", path.join(ROOT, "packages/tower/dist/cli.js")], {
    env: {
      ...process.env,
      LOOKOUT_KEEPER_SECRET: keeperSecret,
      LOOKOUT_NETWORK: "testnet",
      LOOKOUT_PORT: String(port),
      LOOKOUT_DB_PATH: dbPath,
      LOOKOUT_POLL_INTERVAL_MS: "5000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  tower.stdout?.on("data", (chunk) => process.stdout.write(`[${label}] ${chunk}`));
  tower.stderr?.on("data", (chunk) => process.stderr.write(`[${label}] ${chunk}`));
  return tower;
}

async function waitForHealth(port: number): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
    } catch {
      // not up yet
    }
    await sleep(300);
  }
  throw new Error(`tower on port ${port} never became healthy`);
}

async function registerChannel(port: number, channel: string, vault: string): Promise<void> {
  await fetch(`http://127.0.0.1:${port}/channels`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channel, vault }),
  });
}

async function pushCommitment(port: number, channel: string, amount: bigint, signature: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/commitments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channel, amount: String(amount), signature }),
  });
  if (!res.ok) throw new Error(`tower on port ${port} rejected the commitment: ${res.status} ${await res.text()}`);
}

async function main(): Promise<void> {
  console.log("== Deploying one channel, two independent keepers ==");
  const wasm = buildChannelWasm();
  let vaulted: ReturnType<typeof deployChannel>;
  try {
    vaulted = deployChannel({ deposit: DEPOSIT, waitingPeriod: WAITING_PERIOD, feeBps: FEE_BPS });
  } finally {
    wasm.cleanup();
  }
  console.log(`channel=${vaulted.channelId} vault=${vaulted.vaultId}`);
  console.log(`Keeper A (tower A's): ${vaulted.keeperAddr}`);

  const keeperB = approveExtraKeeper(vaulted.runId, `${vaulted.runId}-owner`, vaulted.vaultId, "keeper2");
  console.log(`Keeper B (tower B's): ${keeperB.addr}\n`);

  console.log("== Starting two towers, each with its own keeper, both watching the same channel ==");
  const towerA = startTower("tower A", TOWER_A_PORT, vaulted.keeperSecret, path.join(ROOT, `demo-redundancy-a-${vaulted.runId}.sqlite`));
  const towerB = startTower("tower B", TOWER_B_PORT, keeperB.secret, path.join(ROOT, `demo-redundancy-b-${vaulted.runId}.sqlite`));
  process.on("exit", () => {
    towerA.kill("SIGTERM");
    towerB.kill("SIGTERM");
  });
  await waitForHealth(TOWER_A_PORT);
  await waitForHealth(TOWER_B_PORT);
  await registerChannel(TOWER_A_PORT, vaulted.channelId, vaulted.vaultId);
  await registerChannel(TOWER_B_PORT, vaulted.channelId, vaulted.vaultId);
  console.log(`Tower A status: http://127.0.0.1:${TOWER_A_PORT}/status?channel=${vaulted.channelId}`);
  console.log(`Tower B status: http://127.0.0.1:${TOWER_B_PORT}/status?channel=${vaulted.channelId}\n`);

  console.log("== The payee's server signs a commitment and forwards it to both towers ==");
  const bytes = prepareCommitment(vaulted.channelId, `${vaulted.runId}-payer`, COMMIT_AMOUNT);
  const signature = sign(vaulted.commitmentSecret, bytes);
  await pushCommitment(TOWER_A_PORT, vaulted.channelId, COMMIT_AMOUNT, signature);
  await pushCommitment(TOWER_B_PORT, vaulted.channelId, COMMIT_AMOUNT, signature);
  console.log("Both towers now hold the same commitment, independently.\n");

  console.log("== Tower A is killed. Tower B has no idea, and keeps watching. ==");
  towerA.kill("SIGTERM");
  await sleep(500);

  console.log("\n== The payer closes while tower A is gone ==");
  const close = closeStart(vaulted.channelId, `${vaulted.runId}-payer`);
  console.log(`close_start: ${EXPLORER}/tx/${close.tx}`);

  console.log("\n== Waiting for tower B to rescue on its own ==");
  await waitForRescue(TOWER_B_PORT, vaulted.channelId);
  const row = (await (await fetch(`http://127.0.0.1:${TOWER_B_PORT}/channels/${vaulted.channelId}`)).json()) as {
    lastRescue: { txHash: string };
  };
  console.log(`Tower B's rescue (tower A never saw any of this): ${EXPLORER}/tx/${row.lastRescue.txHash}`);

  console.log("\n== Waiting for the refund waiting period to lapse ==");
  await waitForLedger(close.effectiveLedger);

  console.log("\n== Payer takes back whatever was never settled ==");
  const payerRefund = refund(vaulted.channelId, `${vaulted.runId}-payer`);
  console.log(`refund: ${EXPLORER}/tx/${payerRefund.tx} -- payer got back ${payerRefund.amount} stroops`);

  const keeperFee = (COMMIT_AMOUNT * BigInt(FEE_BPS)) / 10_000n;
  const keptByOwner = COMMIT_AMOUNT - keeperFee;

  console.log("\n================ RESULT ================");
  console.log(`Tower A was killed before the close ever started.`);
  console.log(`Tower B, running independently with its own approved keeper, rescued anyway.`);
  console.log(`Owner still received ${keptByOwner} stroops (after a ${FEE_BPS / 100}% fee to whichever keeper got there).`);
  console.log("==========================================\n");

  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
