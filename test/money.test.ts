import { describe, expect, it } from "vitest";
import { InvalidAmountError, JPY, Money, USD } from "../src/money.js";

describe("Money.parse", () => {
  it("parses dollars and cents exactly", () => {
    expect(Money.parse("125.50", USD).minorUnits).toBe(12550n);
    expect(Money.parse("-3.07", USD).minorUnits).toBe(-307n);
    expect(Money.parse("0.05", USD).minorUnits).toBe(5n);
  });

  it("rejects precision the currency cannot represent, rather than rounding silently", () => {
    expect(() => Money.parse("10.001", USD)).toThrow(InvalidAmountError);
    expect(() => Money.parse("1.5", JPY)).toThrow(InvalidAmountError);
  });

  it("rejects garbage", () => {
    for (const bad of ["", "abc", "1.2.3", "1e5", "$5", "1,000"]) {
      expect(() => Money.parse(bad, USD)).toThrow(InvalidAmountError);
    }
  });

  it("has no float drift by construction", () => {
    const sum = Money.parse("0.10", USD).add(Money.parse("0.20", USD));
    expect(sum.equals(Money.parse("0.30", USD))).toBe(true);
  });

  it("survives sums that would visibly drift in float arithmetic", () => {
    // 0.1 added 1000 times in float is 99.9999999999986; here it is exact.
    let total = Money.zero(USD);
    const dime = Money.parse("0.10", USD);
    for (let i = 0; i < 1000; i++) total = total.add(dime);
    expect(total.format()).toBe("100.00");
  });
});

describe("Money.format", () => {
  it("round-trips", () => {
    for (const s of ["125.50", "-3.07", "0.00", "0.05", "-1000000.99"]) {
      expect(Money.parse(s, USD).format()).toBe(s);
    }
    expect(Money.parse("1200", JPY).format()).toBe("1200");
  });
});

describe("Money.allocate", () => {
  it("splits a third three ways without losing a penny", () => {
    const parts = Money.parse("100.00", USD).allocate([1, 1, 1]);
    expect(parts.map((p) => p.format())).toEqual(["33.34", "33.33", "33.33"]);
    const sum = parts.reduce((a, b) => a.add(b), Money.zero(USD));
    expect(sum.format()).toBe("100.00");
  });

  it("handles uneven ratios exactly", () => {
    const parts = Money.parse("0.05", USD).allocate([3, 7]);
    const sum = parts.reduce((a, b) => a.add(b), Money.zero(USD));
    expect(sum.format()).toBe("0.05");
  });

  it("allocates negative amounts without inventing money", () => {
    const parts = Money.parse("-100.00", USD).allocate([1, 1, 1]);
    const sum = parts.reduce((a, b) => a.add(b), Money.zero(USD));
    expect(sum.format()).toBe("-100.00");
  });

  it("fuzz: 500 random allocations always sum exactly to the original", () => {
    for (let i = 0; i < 500; i++) {
      const units = BigInt(Math.floor(Math.random() * 1_000_000) - 500_000);
      const money = Money.ofMinor(units, USD);
      const ratioCount = 1 + Math.floor(Math.random() * 6);
      const ratios = Array.from({ length: ratioCount }, () =>
        Math.floor(Math.random() * 9) + 1
      );
      const parts = money.allocate(ratios);
      const sum = parts.reduce((a, b) => a.add(b), Money.zero(USD));
      expect(sum.minorUnits).toBe(units);
    }
  });

  it("rejects meaningless ratios", () => {
    const m = Money.parse("10.00", USD);
    expect(() => m.allocate([])).toThrow(InvalidAmountError);
    expect(() => m.allocate([0, 0])).toThrow(InvalidAmountError);
    expect(() => m.allocate([1.5, 2])).toThrow(InvalidAmountError);
    expect(() => m.allocate([-1, 2])).toThrow(InvalidAmountError);
  });
});
