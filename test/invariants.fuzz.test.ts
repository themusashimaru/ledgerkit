/**
 * Invariant fuzzing: throw a thousand random-but-valid entries at the ledger
 * and prove the properties that make it a ledger survive all of them.
 *
 * This is the test that matters most. Example-based tests prove the cases
 * you thought of; property tests prove the cases you didn't.
 */

import { describe, expect, it } from "vitest";
import { Ledger, type Leg, type Side } from "../src/ledger.js";
import { Money, USD } from "../src/money.js";

function mulberry32(seed: number): () => number {
  // Deterministic PRNG so a failure is reproducible from the logged seed.
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ACCOUNTS = [
  "cash",
  "bank",
  "inventory",
  "revenue",
  "cogs",
  "tax_payable",
  "owner_equity",
] as const;

function randomEntry(rand: () => number): { legs: Leg[] } {
  // Build 2-5 legs that balance BY CONSTRUCTION: random debit legs, then
  // credit legs carved out of the same total via allocate(), which the money
  // tests prove is lossless.
  const debitCount = 1 + Math.floor(rand() * 2);
  const creditCount = 1 + Math.floor(rand() * 2);
  const debits: Leg[] = [];
  let total = Money.zero(USD);
  for (let i = 0; i < debitCount; i++) {
    const amount = Money.ofMinor(BigInt(1 + Math.floor(rand() * 100_000)), USD);
    total = total.add(amount);
    debits.push({
      account: ACCOUNTS[Math.floor(rand() * ACCOUNTS.length)] as string,
      side: "debit" as Side,
      amount,
    });
  }
  const ratios = Array.from({ length: creditCount }, () => 1 + Math.floor(rand() * 9));
  const credits: Leg[] = total.allocate(ratios).flatMap((amount) =>
    amount.isPositive()
      ? [{
          account: ACCOUNTS[Math.floor(rand() * ACCOUNTS.length)] as string,
          side: "credit" as Side,
          amount,
        }]
      : []
  );
  // If allocation produced a zero part (tiny totals split many ways), fold it
  // into a single credit for the full total instead.
  if (credits.length !== creditCount || credits.length === 0) {
    return {
      legs: [
        ...debits,
        { account: "owner_equity", side: "credit" as Side, amount: total },
      ],
    };
  }
  return { legs: [...debits, ...credits] };
}

describe("ledger invariants under fuzz", () => {
  it("1000 random entries: books balance, caches agree with the journal, replay changes nothing", () => {
    const seed = Math.floor(Math.random() * 2 ** 31);
    console.log(`fuzz seed: ${seed}`);
    const rand = mulberry32(seed);

    const ledger = new Ledger(USD);
    for (const id of ACCOUNTS) {
      // allowNegative everywhere: this test is about arithmetic invariants,
      // not overdraft policy (which has its own tests).
      ledger.openAccount(id, "asset", { allowNegative: true });
    }

    for (let i = 0; i < 1000; i++) {
      const { legs } = randomEntry(rand);
      const key = rand() < 0.3 ? `fuzz-${i}` : undefined;
      const entry = ledger.post(
        key !== undefined
          ? { description: `fuzz entry ${i}`, legs, idempotencyKey: key }
          : { description: `fuzz entry ${i}`, legs }
      );

      // Idempotent replay mid-stream must be a no-op.
      if (key !== undefined) {
        const before = ledger.entries().length;
        ledger.post({ description: `fuzz entry ${i}`, legs, idempotencyKey: key });
        expect(ledger.entries().length).toBe(before);
      }
      expect(entry.seq).toBe(ledger.entries().length);
    }

    // INVARIANT 1: total debits equal total credits across the whole journal.
    const { totalDebits, totalCredits, balances } = ledger.trialBalance();
    expect(totalDebits.equals(totalCredits)).toBe(true);

    // INVARIANT 2 (same-type corollary): with every account debit-normal,
    // signed balances must sum to exactly zero. Not "close to zero." Zero.
    let net = Money.zero(USD);
    for (const balance of balances.values()) net = net.add(balance);
    expect(net.minorUnits).toBe(0n);

    // INVARIANT 3: the incremental balance cache agrees with a full
    // recomputation from the journal, for every account.
    for (const id of ACCOUNTS) {
      expect(ledger.balance(id).equals(ledger.recomputeBalance(id))).toBe(true);
    }
  });
});
