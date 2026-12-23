import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import type { Chain, ChannelState, VaultCallResult } from "../src/chain.js";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function makeCommitmentKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const publicKeyRaw = Buffer.from(spki.subarray(ED25519_SPKI_PREFIX.length));
  return { publicKeyRaw, privateKey };
}

/** Stands in for the real XDR `prepare_commitment` bytes: still binds channel + amount. */
export function commitmentBytesFor(channel: string, amount: bigint): Buffer {
  return Buffer.from(`chancmmt:${channel}:${amount.toString()}`);
}

export function signCommitment(
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  channel: string,
  amount: bigint,
): Buffer {
  return cryptoSign(null, commitmentBytesFor(channel, amount), privateKey);
}

export interface FakeChainCalls {
  rescue: Array<{ vault: string; keeper: string; channel: string; amount: bigint; signature: Buffer }>;
  sweep: Array<{ vault: string; channel: string; amount: bigint; signature: Buffer }>;
}

export class FakeChain implements Chain {
  calls: FakeChainCalls = { rescue: [], sweep: [] };
  private commitmentKeys = new Map<string, Buffer>();
  private states = new Map<string, ChannelState>();
  private vaultResponses: Partial<Record<"rescue" | "sweep", VaultCallResult>> = {};

  setCommitmentKey(channel: string, key: Buffer): void {
    this.commitmentKeys.set(channel, key);
  }

  setState(channel: string, state: ChannelState): void {
    this.states.set(channel, state);
  }

  setVaultResponse(kind: "rescue" | "sweep", response: VaultCallResult): void {
    this.vaultResponses[kind] = response;
  }

  async getChannelState(channel: string): Promise<ChannelState> {
    const state = this.states.get(channel);
    if (!state) throw new Error(`no fake state for ${channel}`);
    return state;
  }

  async readCommitmentKey(channel: string): Promise<Buffer> {
    const key = this.commitmentKeys.get(channel);
    if (!key) throw new Error(`no fake commitment key for ${channel}`);
    return key;
  }

  async prepareCommitmentBytes(channel: string, amount: bigint): Promise<Buffer> {
    return commitmentBytesFor(channel, amount);
  }

  async rescue(input: {
    vault: string;
    keeper: string;
    channel: string;
    amount: bigint;
    signature: Buffer;
  }): Promise<VaultCallResult> {
    this.calls.rescue.push(input);
    return this.vaultResponses.rescue ?? { ok: true, hash: "fake-rescue-hash", value: input.amount };
  }

  async sweep(input: {
    vault: string;
    channel: string;
    amount: bigint;
    signature: Buffer;
  }): Promise<VaultCallResult> {
    this.calls.sweep.push(input);
    return this.vaultResponses.sweep ?? { ok: true, hash: "fake-sweep-hash", value: input.amount };
  }
}

export function fakeChannelState(overrides: Partial<ChannelState> = {}): ChannelState {
  return {
    balance: 0n,
    refundWaitingPeriod: 60,
    token: "CTOKEN",
    from: "GFROM",
    to: "CVAULT",
    closeEffectiveAtLedger: null,
    currentLedger: 1000,
    ...overrides,
  };
}
