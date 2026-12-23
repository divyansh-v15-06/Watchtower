import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

// Loaded via createRequire rather than a static `import` so bundlers/test
// runners that don't yet recognize `node:sqlite` as a builtin (e.g. Vite's
// import analyzer) don't try to resolve it as a package.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export interface ChannelRow {
  channel: string;
  vault: string;
  commitmentKey: string; // hex, 32 bytes
  refundWaitingPeriod: number;
  coveredAmount: bigint;
  signature: string | null; // hex, 64 bytes, matches coveredAmount
  createdAt: number;
}

export type AttemptKind = "rescue" | "sweep";
export type AttemptStatus = "pending" | "confirmed" | "failed";

export interface AttemptRow {
  id: number;
  channel: string;
  kind: AttemptKind;
  amount: bigint;
  status: AttemptStatus;
  txHash: string | null;
  error: string | null;
  createdAt: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS channels (
  channel TEXT PRIMARY KEY,
  vault TEXT NOT NULL,
  commitment_key TEXT NOT NULL,
  refund_waiting_period INTEGER NOT NULL,
  covered_amount TEXT NOT NULL DEFAULT '0',
  signature TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount TEXT NOT NULL,
  status TEXT NOT NULL,
  tx_hash TEXT,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attempts_channel_idx ON attempts (channel, id DESC);
`;

/** SQLite-backed storage for channels this tower watches and its rescue/sweep attempts. */
export class Store {
  private db: DatabaseSyncType;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /** Register a channel, or no-op if already registered (channel address is immutable). */
  addChannel(input: {
    channel: string;
    vault: string;
    commitmentKey: string;
    refundWaitingPeriod: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO channels (channel, vault, commitment_key, refund_waiting_period, covered_amount, signature, created_at)
         VALUES (?, ?, ?, ?, '0', NULL, ?)
         ON CONFLICT(channel) DO NOTHING`,
      )
      .run(input.channel, input.vault, input.commitmentKey, input.refundWaitingPeriod, Date.now());
  }

  getChannel(channel: string): ChannelRow | undefined {
    const row = this.db
      .prepare(
        `SELECT channel, vault, commitment_key, refund_waiting_period, covered_amount, signature, created_at
         FROM channels WHERE channel = ?`,
      )
      .get(channel) as
      | {
          channel: string;
          vault: string;
          commitment_key: string;
          refund_waiting_period: number;
          covered_amount: string;
          signature: string | null;
          created_at: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      channel: row.channel,
      vault: row.vault,
      commitmentKey: row.commitment_key,
      refundWaitingPeriod: row.refund_waiting_period,
      coveredAmount: BigInt(row.covered_amount),
      signature: row.signature,
      createdAt: row.created_at,
    };
  }

  listChannels(): ChannelRow[] {
    const rows = this.db
      .prepare(
        `SELECT channel, vault, commitment_key, refund_waiting_period, covered_amount, signature, created_at
         FROM channels`,
      )
      .all() as Array<{
      channel: string;
      vault: string;
      commitment_key: string;
      refund_waiting_period: number;
      covered_amount: string;
      signature: string | null;
      created_at: number;
    }>;
    return rows.map((row) => ({
      channel: row.channel,
      vault: row.vault,
      commitmentKey: row.commitment_key,
      refundWaitingPeriod: row.refund_waiting_period,
      coveredAmount: BigInt(row.covered_amount),
      signature: row.signature,
      createdAt: row.created_at,
    }));
  }

  /**
   * Stores a commitment only if it covers more than what's already stored.
   * Returns the covered amount after the call (unchanged if not higher).
   */
  recordCommitment(channel: string, amount: bigint, signatureHex: string): bigint {
    const current = this.getChannel(channel);
    if (!current) throw new Error(`unknown channel: ${channel}`);
    if (amount <= current.coveredAmount) return current.coveredAmount;
    this.db
      .prepare(`UPDATE channels SET covered_amount = ?, signature = ? WHERE channel = ?`)
      .run(amount.toString(), signatureHex, channel);
    return amount;
  }

  recordAttempt(input: { channel: string; kind: AttemptKind; amount: bigint }): number {
    const result = this.db
      .prepare(
        `INSERT INTO attempts (channel, kind, amount, status, tx_hash, error, created_at)
         VALUES (?, ?, ?, 'pending', NULL, NULL, ?)`,
      )
      .run(input.channel, input.kind, input.amount.toString(), Date.now());
    return Number(result.lastInsertRowid);
  }

  completeAttempt(id: number, result: { txHash?: string; error?: string }): void {
    const status: AttemptStatus = result.error ? "failed" : "confirmed";
    this.db
      .prepare(`UPDATE attempts SET status = ?, tx_hash = ?, error = ? WHERE id = ?`)
      .run(status, result.txHash ?? null, result.error ?? null, id);
  }

  lastAttempt(channel: string): AttemptRow | undefined {
    const row = this.db
      .prepare(
        `SELECT id, channel, kind, amount, status, tx_hash, error, created_at
         FROM attempts WHERE channel = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(channel) as
      | {
          id: number;
          channel: string;
          kind: AttemptKind;
          amount: string;
          status: AttemptStatus;
          tx_hash: string | null;
          error: string | null;
          created_at: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      channel: row.channel,
      kind: row.kind,
      amount: BigInt(row.amount),
      status: row.status,
      txHash: row.tx_hash,
      error: row.error,
      createdAt: row.created_at,
    };
  }
}
