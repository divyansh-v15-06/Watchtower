// Direct Soroban RPC calls for actions the payer takes, using @stellar/stellar-sdk.
// The same contractSdk.Client pattern packages/tower/src/chain.ts uses for the
// keeper's rescue/sweep calls, here with the payer's own Keypair as signer.
import { Keypair, contract as contractSdk } from "@stellar/stellar-sdk";

const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
const RPC_URL = "https://soroban-testnet.stellar.org";

/** Invokes a no-argument contract method requiring the signer's auth, and submits it. */
export async function invokeSigned(contractId: string, signer: Keypair, method: string): Promise<{ hash: string }> {
  const nodeSigner = contractSdk.basicNodeSigner(signer, NETWORK_PASSPHRASE);
  const client = await contractSdk.Client.from({
    contractId,
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcUrl: RPC_URL,
    publicKey: signer.publicKey(),
    signTransaction: nodeSigner.signTransaction,
    signAuthEntry: nodeSigner.signAuthEntry,
  });
  // The client's methods are generated at runtime from the on-chain contract
  // spec, so TypeScript can't know their names statically.
  const assembled = await (client as any)[method]();
  const sent = await assembled.signAndSend();
  return { hash: sent.sendTransactionResponse?.hash ?? "" };
}
