/**
 * Money as integer minor units (cents), carried in bigint.
 *
 * Floats are banned at the boundary: there is no fromNumber(). The two ways
 * in are a string ("125.50") or an exact minor-unit count (12550n). This is
 * not pedantry; 0.1 + 0.2 !== 0.3 is how ledgers drift by phantom pennies,
 * and a ledger that can drift is not a ledger.
 */

export interface Currency {
  readonly code: string;
  readonly decimals: number;
}

export const USD: Currency = { code: "USD", decimals: 2 };
export const EUR: Currency = { code: "EUR", decimals: 2 };
export const JPY: Currency = { code: "JPY", decimals: 0 };

export class InvalidAmountError extends Error {}
export class CurrencyMismatchError extends Error {}

export class Money {
  readonly minorUnits: bigint;
  readonly currency: Currency;

  private constructor(minorUnits: bigint, currency: Currency) {
    this.minorUnits = minorUnits;
    this.currency = currency;
    Object.freeze(this);
  }

  /** Exact construction from minor units: Money.ofMinor(12550n, USD) is $125.50 */
  static ofMinor(minorUnits: bigint, currency: Currency): Money {
    return new Money(minorUnits, currency);
  }

  /**
   * Parse a decimal string. Rejects anything that cannot be represented
   * exactly in the currency's minor units: "10.001" in USD is an error, not
   * a rounding decision made silently on your behalf.
   */
  static parse(text: string, currency: Currency): Money {
    const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
    if (!match) {
      throw new InvalidAmountError(`unparseable amount: ${JSON.stringify(text)}`);
    }
    const sign = match[1] ?? "";
    const whole = match[2] ?? "0";
    const frac = match[3] ?? "";
    if (frac.length > currency.decimals) {
      throw new InvalidAmountError(
        `${text} has ${frac.length} decimal places; ${currency.code} allows ${currency.decimals}`
      );
    }
    const scaled =
      BigInt(whole) * 10n ** BigInt(currency.decimals) +
      BigInt(frac.padEnd(currency.decimals, "0") || "0");
    return new Money(sign === "-" ? -scaled : scaled, currency);
  }

  static zero(currency: Currency): Money {
    return new Money(0n, currency);
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency.code !== this.currency.code) {
      throw new CurrencyMismatchError(
        `${this.currency.code} vs ${other.currency.code}`
      );
    }
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits + other.minorUnits, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits - other.minorUnits, this.currency);
  }

  negate(): Money {
    return new Money(-this.minorUnits, this.currency);
  }

  equals(other: Money): boolean {
    return (
      this.currency.code === other.currency.code &&
      this.minorUnits === other.minorUnits
    );
  }

  isZero(): boolean {
    return this.minorUnits === 0n;
  }

  isNegative(): boolean {
    return this.minorUnits < 0n;
  }

  isPositive(): boolean {
    return this.minorUnits > 0n;
  }

  /**
   * Split into parts by ratio without losing a single minor unit
   * (largest-remainder method). allocate([1,1,1]) of $100.00 is
   * [$33.34, $33.33, $33.33]: the sum is EXACTLY the original, always.
   *
   * This is the operation naive code gets wrong with percentages and
   * rounding: three ways of "a third of $100" that sum to $99.99 or $100.01.
   */
  allocate(ratios: readonly number[]): Money[] {
    if (ratios.length === 0 || ratios.some((r) => !Number.isInteger(r) || r < 0)) {
      throw new InvalidAmountError("ratios must be non-negative integers");
    }
    const total = ratios.reduce((a, b) => a + b, 0);
    if (total === 0) {
      throw new InvalidAmountError("ratios must not sum to zero");
    }
    const totalBig = BigInt(total);
    const shares = ratios.map(
      (r) => (this.minorUnits * BigInt(r)) / totalBig
    );
    let remainder = this.minorUnits - shares.reduce((a, b) => a + b, 0n);
    // Distribute the leftover minor units one at a time. For negative
    // amounts the remainder is negative and is distributed as -1s.
    const step = remainder < 0n ? -1n : 1n;
    const result = [...shares];
    let i = 0;
    while (remainder !== 0n) {
      result[i] = (result[i] as bigint) + step;
      remainder -= step;
      i = (i + 1) % result.length;
    }
    return result.map((units) => new Money(units, this.currency));
  }

  /** "125.50", "-3.07", "1200" (JPY) — for display and reports. */
  format(): string {
    const negative = this.minorUnits < 0n;
    const abs = negative ? -this.minorUnits : this.minorUnits;
    if (this.currency.decimals === 0) {
      return `${negative ? "-" : ""}${abs}`;
    }
    const scale = 10n ** BigInt(this.currency.decimals);
    const whole = abs / scale;
    const frac = (abs % scale).toString().padStart(this.currency.decimals, "0");
    return `${negative ? "-" : ""}${whole}.${frac}`;
  }
}
