import { VaultError, type Chain, type VaultCallResult } from "./chain.js";
import type { ChannelRow, Store } from "./store.js";

export type PollAction = "none" | "skip" | "rescue" | "sweep";

export interface PollContext {
  store: Store;
  chain: Chain;
  keeperAddress: string;
}

async function attempt(
  ctx: PollContext,
  kind: "rescue" | "sweep",
  row: ChannelRow,
): Promise<VaultCallResult> {
  const id = ctx.store.recordAttempt({
    channel: row.channel,
    kind,
    amount: row.coveredAmount,
  });
  const signature = Buffer.from(row.signature ?? "", "hex");
  const result =
    kind === "rescue"
      ? await ctx.chain.rescue({
          vault: row.vault,
          keeper: ctx.keeperAddress,
          channel: row.channel,
          amount: row.coveredAmount,
          signature,
        })
      : await ctx.chain.sweep({
          vault: row.vault,
          channel: row.channel,
          amount: row.coveredAmount,
          signature,
        });

  if (result.ok) {
    ctx.store.completeAttempt(id, { txHash: result.hash });
  } else if (result.code === VaultError.NothingToClaim) {
    // Nothing left to claim is a success from the tower's point of view:
    // the channel is already covered, by this tower or another one.
    ctx.store.completeAttempt(id, {});
  } else {
    ctx.store.completeAttempt(id, { error: result.message });
  }
  return result;
}

/**
 * Checks one channel and, if a close is pending and there's an uncovered
 * commitment, rescues (or sweeps) it. Safe to call repeatedly: the vault
 * itself is idempotent (`NothingToClaim`), and a confirmed attempt at the
 * current covered amount is skipped without hitting the chain again.
 */
export async function pollOnce(ctx: PollContext, channel: string): Promise<PollAction> {
  const row = ctx.store.getChannel(channel);
  if (!row) return "none";
  if (row.coveredAmount === 0n || !row.signature) return "none";

  const state = await ctx.chain.getChannelState(channel);
  if (state.closeEffectiveAtLedger === null) return "none";

  const last = ctx.store.lastAttempt(channel);
  if (last && last.status === "confirmed" && last.amount >= row.coveredAmount) {
    return "skip";
  }

  const beforeWaitingDeadline = state.currentLedger < state.closeEffectiveAtLedger;
  if (beforeWaitingDeadline) {
    const rescued = await attempt(ctx, "rescue", row);
    if (rescued.ok || rescued.code === VaultError.NothingToClaim) return "rescue";
    // Rescue failed for some other reason (e.g. not yet an approved keeper
    // elsewhere, a transient RPC error). Sweep is strictly safer — anyone,
    // any time, no fee — so fall through to it rather than wait a cycle.
  }
  await attempt(ctx, "sweep", row);
  return "sweep";
}

export async function pollAll(ctx: PollContext): Promise<Map<string, PollAction>> {
  const results = new Map<string, PollAction>();
  for (const row of ctx.store.listChannels()) {
    results.set(row.channel, await pollOnce(ctx, row.channel));
  }
  return results;
}

export interface PollLoopHandle {
  stop(): void;
}

/** Runs `pollAll` every `intervalMs`, logging (not throwing) on error so one bad cycle doesn't kill the tower. */
export function startPollLoop(
  ctx: PollContext,
  intervalMs: number,
  onError: (err: unknown) => void = console.error,
): PollLoopHandle {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const tick = async () => {
    if (stopped) return;
    try {
      await pollAll(ctx);
    } catch (err) {
      onError(err);
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  void tick();

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
