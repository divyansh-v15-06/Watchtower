import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/store.js";

describe("Store", () => {
  let store: Store;

  beforeEach(() => {
    store = new Store(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  it("registers a channel and reports it as covering zero", () => {
    store.addChannel({
      channel: "CCHANNEL",
      vault: "CVAULT",
      commitmentKey: "ab".repeat(32),
      refundWaitingPeriod: 60,
    });
    const row = store.getChannel("CCHANNEL");
    expect(row).toBeDefined();
    expect(row?.coveredAmount).toBe(0n);
    expect(row?.signature).toBeNull();
  });

  it("is a no-op registering the same channel twice", () => {
    store.addChannel({
      channel: "CCHANNEL",
      vault: "CVAULT",
      commitmentKey: "ab".repeat(32),
      refundWaitingPeriod: 60,
    });
    store.recordCommitment("CCHANNEL", 100n, "sig1");
    store.addChannel({
      channel: "CCHANNEL",
      vault: "CVAULT",
      commitmentKey: "ab".repeat(32),
      refundWaitingPeriod: 60,
    });
    expect(store.getChannel("CCHANNEL")?.coveredAmount).toBe(100n);
  });

  it("only raises the covered amount, never lowers it", () => {
    store.addChannel({
      channel: "CCHANNEL",
      vault: "CVAULT",
      commitmentKey: "ab".repeat(32),
      refundWaitingPeriod: 60,
    });
    expect(store.recordCommitment("CCHANNEL", 100n, "sigA")).toBe(100n);
    expect(store.recordCommitment("CCHANNEL", 50n, "sigB")).toBe(100n);
    expect(store.getChannel("CCHANNEL")?.signature).toBe("sigA");
    expect(store.recordCommitment("CCHANNEL", 150n, "sigC")).toBe(150n);
    expect(store.getChannel("CCHANNEL")?.signature).toBe("sigC");
  });

  it("tracks attempts and their outcome", () => {
    store.addChannel({
      channel: "CCHANNEL",
      vault: "CVAULT",
      commitmentKey: "ab".repeat(32),
      refundWaitingPeriod: 60,
    });
    const id = store.recordAttempt({ channel: "CCHANNEL", kind: "rescue", amount: 100n });
    expect(store.lastAttempt("CCHANNEL")?.status).toBe("pending");
    store.completeAttempt(id, { txHash: "deadbeef" });
    const last = store.lastAttempt("CCHANNEL");
    expect(last?.status).toBe("confirmed");
    expect(last?.txHash).toBe("deadbeef");
  });

  it("records a failed attempt with its error", () => {
    store.addChannel({
      channel: "CCHANNEL",
      vault: "CVAULT",
      commitmentKey: "ab".repeat(32),
      refundWaitingPeriod: 60,
    });
    const id = store.recordAttempt({ channel: "CCHANNEL", kind: "sweep", amount: 100n });
    store.completeAttempt(id, { error: "boom" });
    const last = store.lastAttempt("CCHANNEL");
    expect(last?.status).toBe("failed");
    expect(last?.error).toBe("boom");
  });

  it("lists every registered channel", () => {
    store.addChannel({
      channel: "C1",
      vault: "CVAULT",
      commitmentKey: "ab".repeat(32),
      refundWaitingPeriod: 60,
    });
    store.addChannel({
      channel: "C2",
      vault: "CVAULT",
      commitmentKey: "cd".repeat(32),
      refundWaitingPeriod: 60,
    });
    expect(store.listChannels().map((r) => r.channel).sort()).toEqual(["C1", "C2"]);
  });
});
