// M3 check: a small paid API using @stellar/mpp, with the vault as recipient,
// a plugin-wrapped handler, a real tower, and a client that pays it.
//
// Verifies: after 5 paid requests the tower covers the full amount and
// exposure() is 0. With the tower down, the API still answers and exposure
// rises.
import { spawn, type ChildProcess } from "node:child_process";
import { unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { stellar as serverStellar } from "@stellar/mpp/channel/server";
import { Mppx as ServerMppx, Store as ServerStore } from "mppx/server";
import { stellar as clientStellar } from "@stellar/mpp/channel/client";
import { Mppx as ClientMppx } from "mppx/client";
import { wrapHandler } from "@lookout/plugin";
import { patchGetLatestLedger } from "@lookout/tower";
import { deployChannel } from "./deploy.js";
import { serve } from "./http-bridge.js";

// The channel server method below checks on-chain state by default, which
// hits the same testnet/stellar-sdk incompatibility the tower works around.
// See packages/tower/src/sdk-compat.ts for why.
patchGetLatestLedger();

const ROOT = path.resolve(fileURLToPath(import.meta.url), "../../..");
const DEPOSIT = 500_000_000n; // 50 XLM
const WAITING_PERIOD = 60;
const FEE_BPS = 500;
const PRICE = "1"; // 1 XLM per call (human units; the SDK converts via decimals)
const PRICE_STROOPS = 10_000_000n;
const NUM_CALLS = 5;
const SERVER_PORT = 8989;
const TOWER_PORT = 8787;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// So a thrown error still kills the spawned tower, instead of leaking it to
// squat on TOWER_PORT for the next run.
let activeTower: ChildProcess | undefined;
process.on("exit", () => activeTower?.kill("SIGTERM"));

function waitForHealth(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const attempt = async (): Promise<void> => {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // tower not listening yet
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${url}`);
    await sleep(300);
    return attempt();
  };
  return attempt();
}

async function main(): Promise<void> {
  console.log("== Deploying a fresh vault + channel on testnet ==");
  const d = deployChannel({ deposit: DEPOSIT, waitingPeriod: WAITING_PERIOD, feeBps: FEE_BPS });
  console.log(`vault=${d.vaultId} channel=${d.channelId}`);

  const towerDbPath = path.join(ROOT, `demo-tower-${d.runId}.sqlite`);
  console.log("== Starting the tower ==");
  const tower: ChildProcess = spawn(
    process.execPath,
    ["--no-warnings", path.join(ROOT, "packages/tower/dist/cli.js")],
    {
      env: {
        ...process.env,
        LOOKOUT_KEEPER_SECRET: d.keeperSecret,
        LOOKOUT_NETWORK: "testnet",
        LOOKOUT_PORT: String(TOWER_PORT),
        LOOKOUT_DB_PATH: towerDbPath,
        LOOKOUT_POLL_INTERVAL_MS: "5000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  activeTower = tower;
  tower.stdout?.on("data", (chunk) => process.stdout.write(`[tower] ${chunk}`));
  tower.stderr?.on("data", (chunk) => process.stderr.write(`[tower] ${chunk}`));
  await waitForHealth(`http://127.0.0.1:${TOWER_PORT}/health`);

  console.log("== Registering the channel with the tower ==");
  const registerRes = await fetch(`http://127.0.0.1:${TOWER_PORT}/channels`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channel: d.channelId, vault: d.vaultId }),
  });
  if (!registerRes.ok) {
    throw new Error(`tower rejected channel registration: ${registerRes.status} ${await registerRes.text()}`);
  }

  console.log("== Starting the paid API, wrapped by the plugin ==");
  const serverMppx = ServerMppx.create({
    methods: [
      serverStellar.channel({
        channel: d.channelId,
        commitmentKey: d.commitmentPub,
        recipient: d.vaultId,
        currency: d.token,
        network: "stellar:testnet",
        store: ServerStore.memory(),
      }),
    ],
    secretKey: "lookout-demo-secret-key",
    realm: "localhost",
  });

  async function paidHandler(request: Request): Promise<Response> {
    const result = await serverMppx.stellar.channel({ amount: PRICE })(request);
    if (result.status === 402) return result.challenge;
    return result.withReceipt(
      new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } }),
    );
  }

  const wrapped = wrapHandler(paidHandler, {
    towers: [{ url: `http://127.0.0.1:${TOWER_PORT}` }],
    retryDelayMs: 500,
  });
  const httpServer = serve(wrapped, SERVER_PORT);

  console.log(`== Paying client makes ${NUM_CALLS} requests ==`);
  const clientMppx = ClientMppx.create({
    methods: [
      clientStellar.channel({
        commitmentKey: Keypair.fromSecret(d.commitmentSecret),
        allowedChannels: [d.channelId],
        network: "stellar:testnet",
      }),
    ],
    polyfill: false,
  });

  for (let i = 0; i < NUM_CALLS; i++) {
    const res = await clientMppx.fetch(`http://127.0.0.1:${SERVER_PORT}/resource`);
    if (!res.ok) throw new Error(`paid request ${i + 1} failed: ${res.status} ${await res.text()}`);
    console.log(`  call ${i + 1}: ${res.status}`);
  }

  const expectedCumulative = PRICE_STROOPS * BigInt(NUM_CALLS);
  console.log(`== Waiting for the tower to catch up to ${expectedCumulative} stroops ==`);
  let covered = 0n;
  for (let i = 0; i < 20; i++) {
    const row = (await (await fetch(`http://127.0.0.1:${TOWER_PORT}/channels/${d.channelId}`)).json()) as {
      covered: string;
    };
    covered = BigInt(row.covered);
    if (covered >= expectedCumulative) break;
    await sleep(500);
  }
  const exposureBeforeKill = wrapped.exposure(d.channelId);
  console.log(`tower covered=${covered} exposure=${exposureBeforeKill}`);
  if (covered !== expectedCumulative) {
    throw new Error(`tower only covered ${covered}, expected ${expectedCumulative}`);
  }
  if (exposureBeforeKill !== 0n) {
    throw new Error(`exposure should be 0 once the tower is caught up, got ${exposureBeforeKill}`);
  }

  console.log("== Killing the tower ==");
  tower.kill("SIGTERM");
  await sleep(500);

  console.log("== Making one more paid request with the tower down ==");
  const res = await clientMppx.fetch(`http://127.0.0.1:${SERVER_PORT}/resource`);
  if (!res.ok) throw new Error(`request with tower down failed: ${res.status} ${await res.text()}`);
  console.log(`  call ${NUM_CALLS + 1}: ${res.status} (server still answered, tower is down)`);

  await sleep(200);
  const exposureAfterKill = wrapped.exposure(d.channelId);
  console.log(`exposure after tower down = ${exposureAfterKill}`);
  if (exposureAfterKill <= 0n) {
    throw new Error("exposure should have risen once the tower could not acknowledge the new voucher");
  }

  console.log("\nAll M3 checks passed: the tower covered every voucher while running, and");
  console.log("the API kept answering once it was down, with exposure rising to show it.");

  httpServer.close();
  try {
    unlinkSync(towerDbPath);
  } catch {
    // best-effort cleanup
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
