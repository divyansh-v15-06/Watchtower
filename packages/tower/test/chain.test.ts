import { StrKey, Account } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { ALL_ZEROS } from "../src/chain.js";

describe("ALL_ZEROS", () => {
  it("is a valid StrKey, or every simulated call fails with 'accountId is invalid'", () => {
    expect(StrKey.isValidEd25519PublicKey(ALL_ZEROS)).toBe(true);
    expect(() => new Account(ALL_ZEROS, "0")).not.toThrow();
  });
});
