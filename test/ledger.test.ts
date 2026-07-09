import { describe, expect, it } from "vitest";
import {
  IdempotencyConflictError,
  InsufficientBalanceError,
  InvalidEntryError,
  Ledger,
  UnbalancedEntryError,
  UnknownAccountError,
} from "../src/ledger.js";
import { Money, USD } from "../src/money.js";

const usd = (s: string) => Money.parse(s, USD);

function shopLedger(): Ledger {
  const ledger = new Ledger(USD);
  ledger.openAccount("cash", "asset");
  ledger.openAccount("revenue", "income");
  ledger.openAccount("sales_tax_payable", "liability");
  ledger.openAccount("rent_expense", "expense");
  return ledger;
}

describe("posting", () => {
  it("posts a balanced multi-leg entry (sale with tax)", () => {
    const ledger = shopLedger();
    ledger.post({
      description: "sale #1001",
      legs: [
        { account: "cash", side: "debit", amount: usd("108.75") },
        { account: "revenue", side: "credit", amount: usd("100.00") },
        { account: "sales_tax_payable", side: "credit", amount: usd("8.75") },
      ],
    });
    expect(ledger.balance("cash").format()).toBe("108.75");
    expect(ledger.balance("revenue").format()).toBe("100.00");
    expect(ledger.balance("sales_tax_payable").format()).toBe("8.75");
  });

  it("rejects unbalanced entries: there is no API for breaking the books", () => {
    const ledger = shopLedger();
    expect(() =>
      ledger.post({
        description: "off by a penny",
        legs: [
          { account: "cash", side: "debit", amount: usd("10.00") },
          { account: "revenue", side: "credit", amount: usd("9.99") },
        ],
      })
    ).toThrow(UnbalancedEntryError);
    expect(ledger.entries()).toHaveLength(0);
  });

  it("rejects single-leg entries, unknown accounts, and non-positive legs", () => {
    const ledger = shopLedger();
    expect(() =>
      ledger.post({
        description: "one leg",
        legs: [{ account: "cash", side: "debit", amount: usd("1.00") }],
      })
    ).toThrow(InvalidEntryError);
    expect(() =>
      ledger.post({
        description: "ghost account",
        legs: [
          { account: "petty_cash", side: "debit", amount: usd("1.00") },
          { account: "revenue", side: "credit", amount: usd("1.00") },
        ],
      })
    ).toThrow(UnknownAccountError);
    expect(() =>
      ledger.post({
        description: "negative leg",
        legs: [
          { account: "cash", side: "debit", amount: usd("-5.00") },
          { account: "revenue", side: "credit", amount: usd("-5.00") },
        ],
      })
    ).toThrow(InvalidEntryError);
  });

  it("corrections are reversals, not edits: the journal is immutable", () => {
    const ledger = shopLedger();
    const entry = ledger.post({
      description: "sale",
      legs: [
        { account: "cash", side: "debit", amount: usd("50.00") },
        { account: "revenue", side: "credit", amount: usd("50.00") },
      ],
    });
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.legs)).toBe(true);
    expect(Object.isFrozen(entry.legs[0])).toBe(true);

    ledger.post({
      description: "refund of sale",
      legs: [
        { account: "revenue", side: "debit", amount: usd("50.00") },
        { account: "cash", side: "credit", amount: usd("50.00") },
      ],
    });
    expect(ledger.balance("cash").isZero()).toBe(true);
    expect(ledger.balance("revenue").isZero()).toBe(true);
    expect(ledger.entries()).toHaveLength(2); // both survive as history
  });
});

describe("overdraft policy", () => {
  it("blocks entries that would take a protected account negative, atomically", () => {
    const ledger = shopLedger();
    ledger.post({
      description: "opening float",
      legs: [
        { account: "cash", side: "debit", amount: usd("100.00") },
        { account: "revenue", side: "credit", amount: usd("100.00") },
      ],
    });
    expect(() =>
      ledger.post({
        description: "rent larger than cash on hand",
        legs: [
          { account: "rent_expense", side: "debit", amount: usd("150.00") },
          { account: "cash", side: "credit", amount: usd("150.00") },
        ],
      })
    ).toThrow(InsufficientBalanceError);
    // The failed entry left NOTHING behind: no journal row, no balance change.
    expect(ledger.entries()).toHaveLength(1);
    expect(ledger.balance("cash").format()).toBe("100.00");
    expect(ledger.balance("rent_expense").isZero()).toBe(true);
  });

  it("permits negatives where policy allows them", () => {
    const ledger = new Ledger(USD);
    ledger.openAccount("customer_credit", "liability", { allowNegative: true });
    ledger.openAccount("cash", "asset", { allowNegative: true });
    ledger.post({
      description: "credit applied beyond balance",
      legs: [
        { account: "customer_credit", side: "debit", amount: usd("25.00") },
        { account: "cash", side: "credit", amount: usd("25.00") },
      ],
    });
    expect(ledger.balance("customer_credit").format()).toBe("-25.00");
  });
});

describe("idempotency", () => {
  it("replaying the same key returns the original entry and posts nothing", () => {
    const ledger = shopLedger();
    const input = {
      description: "webhook evt_123",
      idempotencyKey: "evt_123",
      legs: [
        { account: "cash", side: "debit" as const, amount: usd("10.00") },
        { account: "revenue", side: "credit" as const, amount: usd("10.00") },
      ],
    };
    const first = ledger.post(input);
    const second = ledger.post(input);
    expect(second).toBe(first);
    expect(ledger.entries()).toHaveLength(1);
    expect(ledger.balance("cash").format()).toBe("10.00");
  });

  it("same key with different contents is a loud conflict, never a silent skip", () => {
    const ledger = shopLedger();
    ledger.post({
      description: "webhook evt_123",
      idempotencyKey: "evt_123",
      legs: [
        { account: "cash", side: "debit", amount: usd("10.00") },
        { account: "revenue", side: "credit", amount: usd("10.00") },
      ],
    });
    expect(() =>
      ledger.post({
        description: "webhook evt_123",
        idempotencyKey: "evt_123",
        legs: [
          { account: "cash", side: "debit", amount: usd("999.00") },
          { account: "revenue", side: "credit", amount: usd("999.00") },
        ],
      })
    ).toThrow(IdempotencyConflictError);
  });
});

describe("point-in-time balances", () => {
  it("answers balances as of any moment from the journal", () => {
    const ledger = shopLedger();
    const jan = new Date("2026-01-15T12:00:00Z");
    const feb = new Date("2026-02-15T12:00:00Z");
    ledger.post({
      description: "january sale",
      timestamp: jan,
      legs: [
        { account: "cash", side: "debit", amount: usd("100.00") },
        { account: "revenue", side: "credit", amount: usd("100.00") },
      ],
    });
    ledger.post({
      description: "february sale",
      timestamp: feb,
      legs: [
        { account: "cash", side: "debit", amount: usd("40.00") },
        { account: "revenue", side: "credit", amount: usd("40.00") },
      ],
    });
    expect(ledger.balanceAt("cash", new Date("2026-01-31T00:00:00Z")).format()).toBe("100.00");
    expect(ledger.balanceAt("cash", new Date("2026-03-01T00:00:00Z")).format()).toBe("140.00");
    expect(ledger.balanceAt("cash", new Date("2025-12-31T00:00:00Z")).isZero()).toBe(true);
  });
});
