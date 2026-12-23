import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Chain } from "./chain.js";
import { verifyEd25519 } from "./crypto.js";
import type { Store } from "./store.js";

/** A channel's waiting period must cover at least this many poll cycles, or we refuse it. */
export const MIN_POLL_CYCLES = 3;
/** Rough ledger close time, used only to size the waiting-period sanity check. */
const APPROX_LEDGER_SECONDS = 5;

function minWaitingPeriodLedgers(pollIntervalMs: number): number {
  return Math.ceil((pollIntervalMs / 1000 / APPROX_LEDGER_SECONDS) * MIN_POLL_CYCLES);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  return JSON.parse(raw);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(payload);
}

export interface CreateAppOptions {
  store: Store;
  chain: Chain;
  pollIntervalMs: number;
}

/** Builds the tower's HTTP API as a plain request handler, independent of `http.createServer`. */
export function createRequestListener({ store, chain, pollIntervalMs }: CreateAppOptions) {
  return async function listener(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const method = req.method ?? "GET";

      if (method === "GET" && url.pathname === "/health") {
        return send(res, 200, { status: "ok" });
      }

      if (method === "POST" && url.pathname === "/channels") {
        const body = (await readJsonBody(req)) as { channel?: string; vault?: string };
        if (!body.channel || !body.vault) {
          return send(res, 400, { error: "channel and vault are required" });
        }
        const state = await chain.getChannelState(body.channel);
        if (state.to !== body.vault) {
          return send(res, 400, {
            error: "channel's recipient (to) is not the given vault",
            to: state.to,
          });
        }
        const minLedgers = minWaitingPeriodLedgers(pollIntervalMs);
        if (state.refundWaitingPeriod < minLedgers) {
          return send(res, 400, {
            error: `refund_waiting_period (${state.refundWaitingPeriod} ledgers) is too short to poll safely; need at least ${minLedgers}`,
          });
        }
        const commitmentKey = await chain.readCommitmentKey(body.channel);
        store.addChannel({
          channel: body.channel,
          vault: body.vault,
          commitmentKey: commitmentKey.toString("hex"),
          refundWaitingPeriod: state.refundWaitingPeriod,
        });
        return send(res, 201, {
          channel: body.channel,
          vault: body.vault,
          refundWaitingPeriod: state.refundWaitingPeriod,
        });
      }

      if (method === "POST" && url.pathname === "/commitments") {
        const body = (await readJsonBody(req)) as {
          channel?: string;
          amount?: string;
          signature?: string;
        };
        if (!body.channel || !body.amount || !body.signature) {
          return send(res, 400, { error: "channel, amount and signature are required" });
        }
        const row = store.getChannel(body.channel);
        if (!row) return send(res, 404, { error: "channel not registered" });

        const amount = BigInt(body.amount);
        if (amount <= row.coveredAmount) {
          return send(res, 200, { covered: row.coveredAmount.toString() });
        }

        const expectedBytes = await chain.prepareCommitmentBytes(body.channel, amount);
        const signature = Buffer.from(body.signature, "hex");
        const commitmentKey = Buffer.from(row.commitmentKey, "hex");
        if (!verifyEd25519(commitmentKey, expectedBytes, signature)) {
          return send(res, 400, { error: "invalid signature" });
        }

        const covered = store.recordCommitment(body.channel, amount, body.signature);
        return send(res, 200, { covered: covered.toString() });
      }

      const channelMatch = method === "GET" && url.pathname.match(/^\/channels\/(.+)$/);
      if (channelMatch) {
        const row = store.getChannel(decodeURIComponent(channelMatch[1]));
        if (!row) return send(res, 404, { error: "channel not registered" });
        const lastAttempt = store.lastAttempt(row.channel);
        return send(res, 200, {
          channel: row.channel,
          vault: row.vault,
          covered: row.coveredAmount.toString(),
          lastRescue: lastAttempt
            ? {
                kind: lastAttempt.kind,
                amount: lastAttempt.amount.toString(),
                status: lastAttempt.status,
                txHash: lastAttempt.txHash,
              }
            : null,
        });
      }

      send(res, 404, { error: "not found" });
    } catch (err) {
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export function createHttpServer(options: CreateAppOptions): Server {
  return createServer(createRequestListener(options));
}
