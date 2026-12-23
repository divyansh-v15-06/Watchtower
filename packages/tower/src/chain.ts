import {
  Account,
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  contract as contractSdk,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { getChannelState as getChannelStateSdk } from "@stellar/mpp/channel/server";
import type { ChannelState } from "@stellar/mpp/channel/server";
import { patchGetLatestLedger } from "./sdk-compat.js";

export type { ChannelState };

patchGetLatestLedger();

export type NetworkId = "testnet" | "mainnet";

const NETWORK_PASSPHRASE: Record<NetworkId, string> = {
  testnet: "Test SDF Network ; September 2015",
  mainnet: "Public Global Stellar Network ; September 2015",
};

const DEFAULT_RPC_URL: Record<NetworkId, string> = {
  testnet: "https://soroban-testnet.stellar.org",
  mainnet: "https://soroban-rpc.mainnet.stellar.gateway.fm",
};

/** The null account used as a throwaway simulation source. Must be a valid StrKey or every simulated call (`prepare_commitment` included) fails with "accountId is invalid" — caught only by actually running it against real RPC, since `new Account()` doesn't validate its argument. */
export const ALL_ZEROS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const DEFAULT_FEE = "100";

/** The vault's `#[contracterror] Error` codes, mirrored from `contracts/payee-vault/src/lib.rs`. */
export enum VaultError {
  FeeTooHigh = 1,
  NotAKeeper = 2,
  NotInWaitingPeriod = 3,
  NothingToClaim = 4,
}

export type VaultCallResult =
  | { ok: true; hash: string; value: bigint }
  | { ok: false; code: VaultError | null; message: string };

/** What the tower needs from the chain. A fake implementation backs the unit tests. */
export interface Chain {
  getChannelState(channel: string): Promise<ChannelState>;
  readCommitmentKey(channel: string): Promise<Buffer>;
  prepareCommitmentBytes(channel: string, amount: bigint): Promise<Buffer>;
  rescue(input: {
    vault: string;
    keeper: string;
    channel: string;
    amount: bigint;
    signature: Buffer;
  }): Promise<VaultCallResult>;
  sweep(input: {
    vault: string;
    channel: string;
    amount: bigint;
    signature: Buffer;
  }): Promise<VaultCallResult>;
}

export interface RpcChainOptions {
  network: NetworkId;
  rpcUrl?: string;
  keeper: Keypair;
}

/** Checks whether a Soroban ScVal is the enum-variant shape `Vec([Symbol(name)])`. */
function isEnumVariant(scVal: xdr.ScVal, name: string): boolean {
  if (scVal.switch().value !== xdr.ScValType.scvVec().value) return false;
  const vec = scVal.vec();
  return (
    !!vec &&
    vec.length === 1 &&
    vec[0].switch().value === xdr.ScValType.scvSymbol().value &&
    vec[0].sym().toString() === name
  );
}

/** Extracts a vault `#[contracterror]` code from a Soroban error message, if present. */
export function parseContractErrorCode(message: string): number | null {
  const match = message.match(/Error\(Contract,\s*#(\d+)\)/);
  return match ? Number(match[1]) : null;
}

/** The real chain backend: Soroban RPC via `@stellar/stellar-sdk`. */
export class RpcChain implements Chain {
  private server: rpc.Server;
  private networkPassphrase: string;
  private rpcUrl: string;
  private keeper: Keypair;

  constructor(options: RpcChainOptions) {
    this.rpcUrl = options.rpcUrl ?? DEFAULT_RPC_URL[options.network];
    this.networkPassphrase = NETWORK_PASSPHRASE[options.network];
    this.server = new rpc.Server(this.rpcUrl);
    this.keeper = options.keeper;
  }

  async getChannelState(channel: string): Promise<ChannelState> {
    return getChannelStateSdk({ channel, rpcUrl: this.rpcUrl });
  }

  /** Reads `DataKey::CommitmentKey` directly from the channel's instance storage. */
  async readCommitmentKey(channel: string): Promise<Buffer> {
    const instanceKey = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(channel).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
      }),
    );
    const response = await this.server.getLedgerEntries(instanceKey);
    const entry = response.entries?.[0];
    const storage = entry?.val?.contractData?.()?.val?.()?.instance?.()?.storage();
    if (!storage) throw new Error(`channel ${channel}: no instance storage found`);
    for (const item of storage) {
      if (isEnumVariant(item.key(), "CommitmentKey")) {
        const bytes = item.val().bytes();
        return Buffer.from(bytes);
      }
    }
    throw new Error(`channel ${channel}: CommitmentKey not found in instance storage`);
  }

  /** Simulates `prepare_commitment(amount)` to get the exact bytes a commitment must sign. */
  async prepareCommitmentBytes(channel: string, amount: bigint): Promise<Buffer> {
    const account = new Account(ALL_ZEROS, "0");
    const call = new Contract(channel).call(
      "prepare_commitment",
      nativeToScVal(amount, { type: "i128" }),
    );
    const tx = new TransactionBuilder(account, {
      fee: DEFAULT_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(call)
      .setTimeout(30)
      .build();
    const result = await this.server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(result)) {
      const message = "error" in result ? String(result.error) : "simulation failed";
      throw new Error(`prepare_commitment on ${channel}: ${message}`);
    }
    const retval = result.result?.retval;
    if (!retval) throw new Error(`prepare_commitment on ${channel}: no return value`);
    return Buffer.from(retval.bytes());
  }

  async rescue(input: {
    vault: string;
    keeper: string;
    channel: string;
    amount: bigint;
    signature: Buffer;
  }): Promise<VaultCallResult> {
    return this.invokeVault(input.vault, "rescue", {
      keeper: input.keeper,
      channel: input.channel,
      amount: input.amount,
      sig: input.signature,
    });
  }

  async sweep(input: {
    vault: string;
    channel: string;
    amount: bigint;
    signature: Buffer;
  }): Promise<VaultCallResult> {
    return this.invokeVault(input.vault, "sweep", {
      channel: input.channel,
      amount: input.amount,
      sig: input.signature,
    });
  }

  private async invokeVault(
    vault: string,
    method: string,
    args: Record<string, unknown>,
  ): Promise<VaultCallResult> {
    try {
      const signer = contractSdk.basicNodeSigner(this.keeper, this.networkPassphrase);
      const client = await contractSdk.Client.from({
        contractId: vault,
        networkPassphrase: this.networkPassphrase,
        rpcUrl: this.rpcUrl,
        publicKey: this.keeper.publicKey(),
        signTransaction: signer.signTransaction,
        signAuthEntry: signer.signAuthEntry,
      });
      // The client's methods are generated at runtime from the on-chain contract
      // spec, so TypeScript can't know their names or signatures statically.
      const assembled = await (client as any)[method](args);
      const sent = await assembled.signAndSend();
      const value = (sent.result ?? 0n) as bigint;
      return { ok: true, hash: sent.sendTransactionResponse?.hash ?? "", value };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = parseContractErrorCode(message);
      return { ok: false, code, message };
    }
  }
}
