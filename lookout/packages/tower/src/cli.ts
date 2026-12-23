#!/usr/bin/env node
import { Keypair } from "@stellar/stellar-sdk";
import { RpcChain, type NetworkId } from "./chain.js";
import { createHttpServer } from "./http.js";
import { startPollLoop } from "./loop.js";
import { Store } from "./store.js";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing required environment variable: ${name}`);
  return value;
}

function main(): void {
  const keeper = Keypair.fromSecret(requireEnv("LOOKOUT_KEEPER_SECRET"));
  const network = (process.env.LOOKOUT_NETWORK ?? "testnet") as NetworkId;
  const rpcUrl = process.env.LOOKOUT_RPC_URL;
  const port = Number(process.env.LOOKOUT_PORT ?? 8787);
  const dbPath = process.env.LOOKOUT_DB_PATH ?? "lookout-tower.sqlite";
  const pollIntervalMs = Number(process.env.LOOKOUT_POLL_INTERVAL_MS ?? 15_000);

  const store = new Store(dbPath);
  const chain = new RpcChain({ network, rpcUrl, keeper });

  const server = createHttpServer({ store, chain, pollIntervalMs });
  server.listen(port, () => {
    console.log(`lookout tower listening on :${port} (keeper ${keeper.publicKey()})`);
  });

  const loop = startPollLoop({ store, chain, keeperAddress: keeper.publicKey() }, pollIntervalMs);

  const shutdown = () => {
    loop.stop();
    server.close();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
