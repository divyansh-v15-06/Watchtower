import { rpc } from "@stellar/stellar-sdk";

let patched = false;

/**
 * Testnet (and likely pubnet) now closes ledgers with a `StellarValue`
 * extension that `@stellar/stellar-sdk@15.1.0`'s XDR bindings don't know
 * about yet, so `rpc.Server#getLatestLedger` throws
 * `XDR Read Error: unknown StellarValueType member for value 3` trying to
 * decode `headerXdr`/`metadataXdr` -- fields nothing in this codebase (or in
 * `@stellar/mpp`'s `getChannelState`) actually reads. `@stellar/mpp@0.7.1` is
 * pinned to this stellar-sdk version and breaks at the XDR layer on anything
 * newer, so bumping the dependency isn't an option; this patches only the
 * one broken call to use the raw, unparsed response instead.
 *
 * Idempotent and safe to call from multiple entry points (the tower and the
 * demo both need it, since `@stellar/mpp`'s channel server also calls
 * `getLatestLedger` internally when `checkOnChainState` is on).
 */
export function patchGetLatestLedger(): void {
  if (patched) return;
  patched = true;
  const proto = rpc.Server.prototype as unknown as {
    getLatestLedger(): Promise<{
      id: string;
      sequence: number;
      protocolVersion: number;
      closeTime: number;
    }>;
    _getLatestLedger(): Promise<{
      id: string;
      sequence: number;
      protocolVersion: number;
      closeTime: number;
    }>;
  };
  proto.getLatestLedger = function (this: rpc.Server) {
    return proto._getLatestLedger.call(this);
  };
}
