// Deploys a fresh payee vault + one-way-channel pair on testnet, the same
// way scripts/testnet-rescue.sh does, but stopping once the channel is live
// (no close/rescue/refund) so the result is a channel a demo can pay into.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StrKey } from "@stellar/stellar-sdk";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "../../..");
const UPSTREAM_COMMIT = "25dea1b";

export interface Deployment {
  runId: string;
  payerAddr: string;
  ownerAddr: string;
  keeperAddr: string;
  keeperSecret: string;
  commitmentPub: string;
  commitmentSecret: string;
  vaultId: string;
  channelId: string;
  token: string;
}

export interface DeployOptions {
  deposit: bigint;
  waitingPeriod: number;
  feeBps: number;
}

function sh(cmd: string, args: string[], cwd?: string): string {
  return execFileSync(cmd, args, { cwd, encoding: "utf8" }).trim();
}

export function deployChannel(options: DeployOptions): Deployment {
  const runId = `session-${Date.now()}`;

  for (const role of ["payer", "owner", "keeper"]) {
    sh("stellar", ["keys", "generate", "--network", "testnet", "--fund", "--overwrite", `${runId}-${role}`]);
  }
  sh("stellar", ["keys", "generate", "--overwrite", `${runId}-commitment`]);

  const payerAddr = sh("stellar", ["keys", "address", `${runId}-payer`]);
  const ownerAddr = sh("stellar", ["keys", "address", `${runId}-owner`]);
  const keeperAddr = sh("stellar", ["keys", "address", `${runId}-keeper`]);
  const keeperSecret = sh("stellar", ["keys", "show", `${runId}-keeper`]);
  const commitmentPub = sh("stellar", ["keys", "address", `${runId}-commitment`]);
  const commitmentSecret = sh("stellar", ["keys", "show", `${runId}-commitment`]);
  const commitmentPubHex = Buffer.from(StrKey.decodeEd25519PublicKey(commitmentPub)).toString("hex");

  console.log("[deploy] building the payee vault");
  sh("stellar", ["contract", "build"], ROOT);
  const vaultWasm = path.join(ROOT, "target/wasm32v1-none/release/payee_vault.wasm");

  console.log(`[deploy] deploying vault (owner=${ownerAddr}, fee_bps=${options.feeBps})`);
  const vaultId = sh("stellar", [
    "contract",
    "deploy",
    "--wasm",
    vaultWasm,
    "--source-account",
    `${runId}-owner`,
    "--network",
    "testnet",
    "--",
    "--owner",
    ownerAddr,
    "--fee_bps",
    String(options.feeBps),
  ]);

  console.log("[deploy] owner approves the keeper");
  sh("stellar", [
    "contract",
    "invoke",
    "--id",
    vaultId,
    "--source-account",
    `${runId}-owner`,
    "--network",
    "testnet",
    "--",
    "set_keeper",
    "--keeper",
    keeperAddr,
    "--allowed",
    "true",
  ]);

  console.log(`[deploy] fetching + building upstream one-way-channel at ${UPSTREAM_COMMIT}`);
  const upstreamDir = mkdtempSync(path.join(tmpdir(), "lookout-channel-"));
  try {
    sh("git", ["clone", "--quiet", "https://github.com/stellar-experimental/one-way-channel.git", upstreamDir]);
    sh("git", ["checkout", "--quiet", UPSTREAM_COMMIT], upstreamDir);
    sh("stellar", ["contract", "build", "--package", "channel"], upstreamDir);
    const channelWasm = path.join(upstreamDir, "target/wasm32v1-none/release/channel.wasm");

    const token = sh("stellar", ["contract", "id", "asset", "--asset", "native", "--network", "testnet"]);

    console.log(
      `[deploy] deploying channel (to=${vaultId}, deposit=${options.deposit}, waiting_period=${options.waitingPeriod})`,
    );
    const channelId = sh("stellar", [
      "contract",
      "deploy",
      "--wasm",
      channelWasm,
      "--source-account",
      `${runId}-payer`,
      "--network",
      "testnet",
      "--",
      "--token",
      token,
      "--from",
      payerAddr,
      "--commitment_key",
      commitmentPubHex,
      "--to",
      vaultId,
      "--amount",
      String(options.deposit),
      "--refund_waiting_period",
      String(options.waitingPeriod),
    ]);

    return {
      runId,
      payerAddr,
      ownerAddr,
      keeperAddr,
      keeperSecret,
      commitmentPub,
      commitmentSecret,
      vaultId,
      channelId,
      token,
    };
  } finally {
    rmSync(upstreamDir, { recursive: true, force: true });
  }
}
