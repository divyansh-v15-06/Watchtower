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
  payerSecret: string;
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

/** Clones and builds the upstream channel wasm once, for callers deploying more than one channel. */
export function buildChannelWasm(): { wasmPath: string; cleanup: () => void } {
  console.log(`[deploy] fetching + building upstream one-way-channel at ${UPSTREAM_COMMIT}`);
  const upstreamDir = mkdtempSync(path.join(tmpdir(), "lookout-channel-"));
  sh("git", ["clone", "--quiet", "https://github.com/stellar-experimental/one-way-channel.git", upstreamDir]);
  sh("git", ["checkout", "--quiet", UPSTREAM_COMMIT], upstreamDir);
  sh("stellar", ["contract", "build", "--package", "channel"], upstreamDir);
  const wasmPath = path.join(upstreamDir, "target/wasm32v1-none/release/channel.wasm");
  return { wasmPath, cleanup: () => rmSync(upstreamDir, { recursive: true, force: true }) };
}

export interface PlainDeployment {
  runId: string;
  payerAddr: string;
  payerSecret: string;
  recipientAddr: string;
  recipientSecret: string;
  commitmentPub: string;
  commitmentSecret: string;
  channelId: string;
  token: string;
}

/** Deploys a channel paying a plain account, the way most MPP integrations do today -- no vault, no keeper. */
export function deployPlainChannel(options: DeployOptions, channelWasm: string): PlainDeployment {
  const runId = `plain-${Date.now()}`;

  for (const role of ["payer", "recipient"]) {
    sh("stellar", ["keys", "generate", "--network", "testnet", "--fund", "--overwrite", `${runId}-${role}`]);
  }
  sh("stellar", ["keys", "generate", "--overwrite", `${runId}-commitment`]);

  const payerAddr = sh("stellar", ["keys", "address", `${runId}-payer`]);
  const payerSecret = sh("stellar", ["keys", "show", `${runId}-payer`]);
  const recipientAddr = sh("stellar", ["keys", "address", `${runId}-recipient`]);
  const recipientSecret = sh("stellar", ["keys", "show", `${runId}-recipient`]);
  const commitmentPub = sh("stellar", ["keys", "address", `${runId}-commitment`]);
  const commitmentSecret = sh("stellar", ["keys", "show", `${runId}-commitment`]);
  const commitmentPubHex = Buffer.from(StrKey.decodeEd25519PublicKey(commitmentPub)).toString("hex");

  const token = sh("stellar", ["contract", "id", "asset", "--asset", "native", "--network", "testnet"]);

  console.log(`[deploy] deploying a plain channel (to=${recipientAddr}, deposit=${options.deposit})`);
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
    recipientAddr,
    "--amount",
    String(options.deposit),
    "--refund_waiting_period",
    String(options.waitingPeriod),
  ]);

  return { runId, payerAddr, payerSecret, recipientAddr, recipientSecret, commitmentPub, commitmentSecret, channelId, token };
}

export interface Keeper {
  addr: string;
  secret: string;
}

/** Generates a fresh funded identity and has the vault's owner approve it as an additional keeper. */
export function approveExtraKeeper(runId: string, ownerRunAlias: string, vaultId: string, label: string): Keeper {
  const alias = `${runId}-${label}`;
  sh("stellar", ["keys", "generate", "--network", "testnet", "--fund", "--overwrite", alias]);
  const addr = sh("stellar", ["keys", "address", alias]);
  const secret = sh("stellar", ["keys", "show", alias]);
  sh("stellar", [
    "contract",
    "invoke",
    "--id",
    vaultId,
    "--source-account",
    ownerRunAlias,
    "--network",
    "testnet",
    "--",
    "set_keeper",
    "--keeper",
    addr,
    "--allowed",
    "true",
  ]);
  return { addr, secret };
}

export function deployChannel(options: DeployOptions): Deployment {
  const runId = `session-${Date.now()}`;

  for (const role of ["payer", "owner", "keeper"]) {
    sh("stellar", ["keys", "generate", "--network", "testnet", "--fund", "--overwrite", `${runId}-${role}`]);
  }
  sh("stellar", ["keys", "generate", "--overwrite", `${runId}-commitment`]);

  const payerAddr = sh("stellar", ["keys", "address", `${runId}-payer`]);
  const payerSecret = sh("stellar", ["keys", "show", `${runId}-payer`]);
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
      payerSecret,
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
