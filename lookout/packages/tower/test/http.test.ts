import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHttpServer } from "../src/http.js";
import { Store } from "../src/store.js";
import { FakeChain, fakeChannelState, makeCommitmentKeypair, signCommitment } from "./fakes.js";

const POLL_INTERVAL_MS = 15_000;

describe("tower HTTP API", () => {
  let store: Store;
  let chain: FakeChain;
  let server: ReturnType<typeof createHttpServer>;
  let baseUrl: string;

  beforeEach(async () => {
    store = new Store(":memory:");
    chain = new FakeChain();
    server = createHttpServer({ store, chain, pollIntervalMs: POLL_INTERVAL_MS });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });

  it("answers /health", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("registers a channel whose recipient is the given vault", async () => {
    chain.setCommitmentKey("CCHANNEL", Buffer.alloc(32));
    chain.setState("CCHANNEL", fakeChannelState({ to: "CVAULT", refundWaitingPeriod: 60 }));
    const res = await fetch(`${baseUrl}/channels`, {
      method: "POST",
      body: JSON.stringify({ channel: "CCHANNEL", vault: "CVAULT" }),
    });
    expect(res.status).toBe(201);
    expect(store.getChannel("CCHANNEL")).toBeDefined();
  });

  it("rejects a channel whose recipient is not the given vault", async () => {
    chain.setState("CCHANNEL", fakeChannelState({ to: "CSOMEONE_ELSE", refundWaitingPeriod: 60 }));
    const res = await fetch(`${baseUrl}/channels`, {
      method: "POST",
      body: JSON.stringify({ channel: "CCHANNEL", vault: "CVAULT" }),
    });
    expect(res.status).toBe(400);
    expect(store.getChannel("CCHANNEL")).toBeUndefined();
  });

  it("rejects a channel whose waiting period is too short to poll safely", async () => {
    chain.setState("CCHANNEL", fakeChannelState({ to: "CVAULT", refundWaitingPeriod: 1 }));
    const res = await fetch(`${baseUrl}/channels`, {
      method: "POST",
      body: JSON.stringify({ channel: "CCHANNEL", vault: "CVAULT" }),
    });
    expect(res.status).toBe(400);
    expect(store.getChannel("CCHANNEL")).toBeUndefined();
  });

  describe("with a registered channel", () => {
    let commitmentKey: ReturnType<typeof makeCommitmentKeypair>;

    beforeEach(async () => {
      commitmentKey = makeCommitmentKeypair();
      chain.setCommitmentKey("CCHANNEL", commitmentKey.publicKeyRaw);
      chain.setState("CCHANNEL", fakeChannelState({ to: "CVAULT", refundWaitingPeriod: 60 }));
      await fetch(`${baseUrl}/channels`, {
        method: "POST",
        body: JSON.stringify({ channel: "CCHANNEL", vault: "CVAULT" }),
      });
    });

    it("accepts a genuinely signed commitment and reports it as covered", async () => {
      const amount = 1000n;
      const signature = signCommitment(commitmentKey.privateKey, "CCHANNEL", amount);
      const res = await fetch(`${baseUrl}/commitments`, {
        method: "POST",
        body: JSON.stringify({
          channel: "CCHANNEL",
          amount: amount.toString(),
          signature: signature.toString("hex"),
        }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ covered: "1000" });

      const status = await fetch(`${baseUrl}/channels/CCHANNEL`);
      expect((await status.json()).covered).toBe("1000");
    });

    it("reports close status and current ledger for the live status page", async () => {
      chain.setState(
        "CCHANNEL",
        fakeChannelState({ to: "CVAULT", refundWaitingPeriod: 60, closeEffectiveAtLedger: 1200, currentLedger: 1150 }),
      );
      const res = await fetch(`${baseUrl}/channels/CCHANNEL`);
      expect(await res.json()).toMatchObject({ closeEffectiveAtLedger: 1200, currentLedger: 1150 });
    });

    it("serves the live status page", async () => {
      const res = await fetch(`${baseUrl}/status`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain("Lookout");
    });

    it("rejects a forged signature", async () => {
      const amount = 1000n;
      const forger = makeCommitmentKeypair();
      const signature = signCommitment(forger.privateKey, "CCHANNEL", amount);
      const res = await fetch(`${baseUrl}/commitments`, {
        method: "POST",
        body: JSON.stringify({
          channel: "CCHANNEL",
          amount: amount.toString(),
          signature: signature.toString("hex"),
        }),
      });
      expect(res.status).toBe(400);
      expect(store.getChannel("CCHANNEL")?.coveredAmount).toBe(0n);
    });

    it("rejects a signature made for a different channel", async () => {
      const amount = 1000n;
      // Valid signature from the right key, but over a different channel's bytes.
      const signature = signCommitment(commitmentKey.privateKey, "CSOME_OTHER_CHANNEL", amount);
      const res = await fetch(`${baseUrl}/commitments`, {
        method: "POST",
        body: JSON.stringify({
          channel: "CCHANNEL",
          amount: amount.toString(),
          signature: signature.toString("hex"),
        }),
      });
      expect(res.status).toBe(400);
      expect(store.getChannel("CCHANNEL")?.coveredAmount).toBe(0n);
    });

    it("accepts a higher commitment but ignores a lower one without erroring", async () => {
      const high = signCommitment(commitmentKey.privateKey, "CCHANNEL", 1000n);
      await fetch(`${baseUrl}/commitments`, {
        method: "POST",
        body: JSON.stringify({ channel: "CCHANNEL", amount: "1000", signature: high.toString("hex") }),
      });

      const low = signCommitment(commitmentKey.privateKey, "CCHANNEL", 500n);
      const res = await fetch(`${baseUrl}/commitments`, {
        method: "POST",
        body: JSON.stringify({ channel: "CCHANNEL", amount: "500", signature: low.toString("hex") }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ covered: "1000" });
      expect(store.getChannel("CCHANNEL")?.coveredAmount).toBe(1000n);
    });

    it("404s for a channel that was never registered", async () => {
      const res = await fetch(`${baseUrl}/channels/CNEVER_REGISTERED`);
      expect(res.status).toBe(404);
    });
  });
});
