import { describe, expect, it } from "vitest";
import { VaultError } from "../src/chain.js";
import { pollOnce } from "../src/loop.js";
import { Store } from "../src/store.js";
import { FakeChain, fakeChannelState } from "./fakes.js";

const KEEPER = "GKEEPER";

function setup() {
  const store = new Store(":memory:");
  const chain = new FakeChain();
  store.addChannel({
    channel: "CCHANNEL",
    vault: "CVAULT",
    commitmentKey: "ab".repeat(32),
    refundWaitingPeriod: 60,
  });
  return { store, chain };
}

describe("pollOnce", () => {
  it("does nothing when no close is pending", async () => {
    const { store, chain } = setup();
    store.recordCommitment("CCHANNEL", 100n, "sig");
    chain.setState("CCHANNEL", fakeChannelState({ closeEffectiveAtLedger: null }));

    const action = await pollOnce({ store, chain, keeperAddress: KEEPER }, "CCHANNEL");
    expect(action).toBe("none");
    expect(chain.calls.rescue).toHaveLength(0);
    expect(chain.calls.sweep).toHaveLength(0);
  });

  it("does nothing when there is no commitment to protect yet", async () => {
    const { store, chain } = setup();
    chain.setState("CCHANNEL", fakeChannelState({ closeEffectiveAtLedger: 2000, currentLedger: 1000 }));

    const action = await pollOnce({ store, chain, keeperAddress: KEEPER }, "CCHANNEL");
    expect(action).toBe("none");
  });

  it("rescues when a close is pending and we're before the deadline", async () => {
    const { store, chain } = setup();
    store.recordCommitment("CCHANNEL", 100n, "ab".repeat(32));
    chain.setState("CCHANNEL", fakeChannelState({ closeEffectiveAtLedger: 2000, currentLedger: 1000 }));

    const action = await pollOnce({ store, chain, keeperAddress: KEEPER }, "CCHANNEL");
    expect(action).toBe("rescue");
    expect(chain.calls.rescue).toHaveLength(1);
    expect(chain.calls.rescue[0]).toMatchObject({ vault: "CVAULT", channel: "CCHANNEL", amount: 100n });
    expect(chain.calls.sweep).toHaveLength(0);
    expect(store.lastAttempt("CCHANNEL")?.status).toBe("confirmed");
  });

  it("sweeps directly once the waiting deadline has passed", async () => {
    const { store, chain } = setup();
    store.recordCommitment("CCHANNEL", 100n, "ab".repeat(32));
    chain.setState("CCHANNEL", fakeChannelState({ closeEffectiveAtLedger: 1000, currentLedger: 1500 }));

    const action = await pollOnce({ store, chain, keeperAddress: KEEPER }, "CCHANNEL");
    expect(action).toBe("sweep");
    expect(chain.calls.rescue).toHaveLength(0);
    expect(chain.calls.sweep).toHaveLength(1);
  });

  it("falls back to sweep in the same cycle if rescue fails", async () => {
    const { store, chain } = setup();
    store.recordCommitment("CCHANNEL", 100n, "ab".repeat(32));
    chain.setState("CCHANNEL", fakeChannelState({ closeEffectiveAtLedger: 2000, currentLedger: 1000 }));
    chain.setVaultResponse("rescue", { ok: false, code: VaultError.NotAKeeper, message: "Error(Contract, #2)" });

    const action = await pollOnce({ store, chain, keeperAddress: KEEPER }, "CCHANNEL");
    expect(action).toBe("sweep");
    expect(chain.calls.rescue).toHaveLength(1);
    expect(chain.calls.sweep).toHaveLength(1);
  });

  it("treats NothingToClaim from rescue as done, without sweeping", async () => {
    const { store, chain } = setup();
    store.recordCommitment("CCHANNEL", 100n, "ab".repeat(32));
    chain.setState("CCHANNEL", fakeChannelState({ closeEffectiveAtLedger: 2000, currentLedger: 1000 }));
    chain.setVaultResponse("rescue", {
      ok: false,
      code: VaultError.NothingToClaim,
      message: "Error(Contract, #4)",
    });

    const action = await pollOnce({ store, chain, keeperAddress: KEEPER }, "CCHANNEL");
    expect(action).toBe("rescue");
    expect(chain.calls.sweep).toHaveLength(0);
  });

  it("skips a channel it has already confirmed at the current covered amount", async () => {
    const { store, chain } = setup();
    store.recordCommitment("CCHANNEL", 100n, "ab".repeat(32));
    chain.setState("CCHANNEL", fakeChannelState({ closeEffectiveAtLedger: 2000, currentLedger: 1000 }));

    await pollOnce({ store, chain, keeperAddress: KEEPER }, "CCHANNEL");
    expect(chain.calls.rescue).toHaveLength(1);

    const action = await pollOnce({ store, chain, keeperAddress: KEEPER }, "CCHANNEL");
    expect(action).toBe("skip");
    expect(chain.calls.rescue).toHaveLength(1); // unchanged: no second call
  });

  it("acts again if the covered amount increases after a confirmed rescue", async () => {
    const { store, chain } = setup();
    store.recordCommitment("CCHANNEL", 100n, "ab".repeat(32));
    chain.setState("CCHANNEL", fakeChannelState({ closeEffectiveAtLedger: 2000, currentLedger: 1000 }));
    await pollOnce({ store, chain, keeperAddress: KEEPER }, "CCHANNEL");

    store.recordCommitment("CCHANNEL", 200n, "cd".repeat(32));
    const action = await pollOnce({ store, chain, keeperAddress: KEEPER }, "CCHANNEL");
    expect(action).toBe("rescue");
    expect(chain.calls.rescue).toHaveLength(2);
    expect(chain.calls.rescue[1].amount).toBe(200n);
  });
});
