import { Credential } from "mppx";

export interface Tower {
  /** Base URL of a tower instance, e.g. `http://localhost:8787`. */
  url: string;
}

export type FetchHandler = (request: Request) => Promise<Response>;

export interface WrapOptions {
  /** One or more towers to notify. Sent to all of them; any can save the day. */
  towers: Tower[];
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Called (never thrown) when a tower send fails, for logging. */
  onTowerError?: (towerUrl: string, err: unknown) => void;
  /** Delay before retrying a channel with any unacknowledged towers. @default 2000 */
  retryDelayMs?: number;
}

interface ChannelExposure {
  /** Highest voucher amount this server has accepted for this channel. */
  latestAccepted: bigint;
  /** Highest amount any tower has acknowledged covering, across all towers. */
  highestAcked: bigint;
  /** Whether a retry is already scheduled for this channel. */
  retryScheduled: boolean;
}

interface VoucherCredentialPayload {
  action?: string;
  amount?: string;
  signature?: string;
}

/**
 * Wraps a fetch-style MPP handler (`(Request) => Promise<Response>`, as any
 * `@stellar/mpp` channel server produces). After the inner handler accepts a
 * voucher — any response that isn't a 402 — the voucher is pushed to every
 * configured tower in the background. This never slows down or can break the
 * paid response: tower calls happen after the response is already decided,
 * and their failures are swallowed (just reported) and retried later.
 */
export function wrapHandler(handler: FetchHandler, options: WrapOptions): FetchHandler & {
  /** The amount accepted from the payer but not yet acknowledged by any tower, i.e. what the payee could still lose. */
  exposure(channel: string): bigint;
} {
  const fetchImpl = options.fetchImpl ?? fetch;
  const retryDelayMs = options.retryDelayMs ?? 2000;
  const channels = new Map<string, ChannelExposure>();
  const lastSignature = new Map<string, string>();

  function getOrInit(channel: string): ChannelExposure {
    let state = channels.get(channel);
    if (!state) {
      state = { latestAccepted: 0n, highestAcked: 0n, retryScheduled: false };
      channels.set(channel, state);
    }
    return state;
  }

  /** Sends the channel's *current* latest voucher to every tower, however many times this is called. */
  async function pushToTowers(channel: string): Promise<void> {
    const state = getOrInit(channel);
    const amount = state.latestAccepted;
    if (amount <= state.highestAcked) return; // already fully covered

    let anyFailed = false;
    for (const tower of options.towers) {
      try {
        const res = await fetchImpl(`${tower.url}/commitments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            channel,
            amount: amount.toString(),
            signature: lastSignature.get(channel) ?? "",
          }),
        });
        if (!res.ok) {
          anyFailed = true;
          options.onTowerError?.(tower.url, new Error(`tower responded ${res.status}`));
          continue;
        }
        const body = (await res.json()) as { covered: string };
        const covered = BigInt(body.covered);
        if (covered > state.highestAcked) state.highestAcked = covered;
      } catch (err) {
        anyFailed = true;
        options.onTowerError?.(tower.url, err);
      }
    }

    // Re-check against the live state: a newer voucher may have arrived
    // while we were sending, in which case we're not done regardless.
    if ((anyFailed || state.latestAccepted > state.highestAcked) && !state.retryScheduled) {
      state.retryScheduled = true;
      setTimeout(() => {
        state.retryScheduled = false;
        void pushToTowers(channel);
      }, retryDelayMs).unref?.();
    }
  }

  async function listener(request: Request): Promise<Response> {
    let credential: ReturnType<typeof Credential.fromRequest> | null = null;
    try {
      credential = Credential.fromRequest(request);
    } catch {
      // No (or unparseable) payment credential on this request — nothing to forward.
    }

    const response = await handler(request);

    if (credential && response.status !== 402) {
      const payload = credential.payload as VoucherCredentialPayload;
      const channel = (credential.challenge.request as Record<string, unknown> | undefined)?.channel;
      if (
        payload?.action === "voucher" &&
        typeof payload.amount === "string" &&
        typeof payload.signature === "string" &&
        typeof channel === "string"
      ) {
        const amount = BigInt(payload.amount);
        const state = getOrInit(channel);
        if (amount > state.latestAccepted) {
          state.latestAccepted = amount;
          lastSignature.set(channel, payload.signature);
        }
        // Fire-and-forget: must never slow down or break the paid response.
        void pushToTowers(channel);
      }
    }

    return response;
  }

  listener.exposure = (channel: string): bigint => {
    const state = channels.get(channel);
    if (!state) return 0n;
    const diff = state.latestAccepted - state.highestAcked;
    return diff > 0n ? diff : 0n;
  };

  return listener;
}
