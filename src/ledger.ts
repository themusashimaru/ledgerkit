/**
 * A double-entry ledger with the invariants that keep money honest:
 *
 *   1. Every entry balances. Debits equal credits, enforced at posting time.
 *      There is no API for writing an unbalanced entry.
 *   2. The journal is append-only and immutable. Corrections are new
 *      entries (reversals), never edits. History is evidence.
 *   3. Money is integer minor units (see money.ts). No floats, no drift.
 *   4. Posting is idempotent. Same idempotency key = same entry returned;
 *      same key with DIFFERENT contents = loud conflict, never silence.
 *   5. Balances are derived state. Any cached balance can be recomputed
 *      from the journal and must agree with it (the tests enforce this).
 */

import { CurrencyMismatchError, Money, type Currency } from "./money.js";

export type AccountType = "asset" | "liability" | "equity" | "income" | "expense";
export type Side = "debit" | "credit";

/** Which side increases an account of this type (the "normal balance"). */
const NORMAL_SIDE: Record<AccountType, Side> = {
  asset: "debit",
  expense: "debit",
  liability: "credit",
  equity: "credit",
  income: "credit",
};

export class UnbalancedEntryError extends Error {}
export class UnknownAccountError extends Error {}
export class DuplicateAccountError extends Error {}
export class InsufficientBalanceError extends Error {}
export class IdempotencyConflictError extends Error {}
export class InvalidEntryError extends Error {}

export interface Account {
  readonly id: string;
  readonly type: AccountType;
  /**
   * Whether this account's normal balance may go negative. A cash drawer
   * usually may not; a customer-credit liability might. Overdraft is a
   * POLICY, so it's a per-account decision, not a global one.
   */
  readonly allowNegative: boolean;
}

export interface Leg {
  readonly account: string;
  readonly side: Side;
  readonly amount: Money;
}

export interface EntryInput {
  readonly description: string;
  readonly legs: readonly Leg[];
  /** Caller-supplied dedupe key: webhook event id, POS transaction number... */
  readonly idempotencyKey?: string;
  /** Effective time; defaults to now. Drives point-in-time balances. */
  readonly timestamp?: Date;
}

export interface JournalEntry {
  readonly seq: number;
  readonly description: string;
  readonly legs: readonly Leg[];
  readonly idempotencyKey: string | undefined;
  readonly timestamp: Date;
}

export class Ledger {
  readonly currency: Currency;
  private readonly accounts = new Map<string, Account>();
  private readonly journal: JournalEntry[] = [];
  private readonly byIdempotencyKey = new Map<string, JournalEntry>();
  /** Signed normal balance per account: derived, disposable, cross-checked. */
  private readonly balances = new Map<string, Money>();

  constructor(currency: Currency) {
    this.currency = currency;
  }

  openAccount(
    id: string,
    type: AccountType,
    opts: { allowNegative?: boolean } = {}
  ): Account {
    if (this.accounts.has(id)) {
      throw new DuplicateAccountError(`account already exists: ${id}`);
    }
    const account: Account = Object.freeze({
      id,
      type,
      allowNegative: opts.allowNegative ?? false,
    });
    this.accounts.set(id, account);
    this.balances.set(id, Money.zero(this.currency));
    return account;
  }

  /**
   * Post a balanced entry. This is the only write path into the journal.
   */
  post(input: EntryInput): JournalEntry {
    // Idempotent replay: same key returns the original entry. Same key with
    // different contents is a bug in the caller and must be loud.
    if (input.idempotencyKey !== undefined) {
      const existing = this.byIdempotencyKey.get(input.idempotencyKey);
      if (existing) {
        if (!this.sameContents(existing, input)) {
          throw new IdempotencyConflictError(
            `idempotency key ${input.idempotencyKey} was already used by entry ` +
              `#${existing.seq} with different contents`
          );
        }
        return existing;
      }
    }

    this.validate(input);

    const entry: JournalEntry = Object.freeze({
      seq: this.journal.length + 1,
      description: input.description,
      legs: Object.freeze(input.legs.map((leg) => Object.freeze({ ...leg }))),
      idempotencyKey: input.idempotencyKey,
      timestamp: input.timestamp ?? new Date(),
    });

    // Apply to the balance cache, then enforce per-account overdraft policy.
    // Policy failure rolls the cache back and rejects the entry whole:
    // entries are atomic, there is no partial posting.
    const applied: Array<{ account: string; delta: Money }> = [];
    for (const leg of entry.legs) {
      const delta = this.signedDelta(leg);
      const next = (this.balances.get(leg.account) as Money).add(delta);
      this.balances.set(leg.account, next);
      applied.push({ account: leg.account, delta });
    }
    const violator = entry.legs.find((leg) => {
      const account = this.accounts.get(leg.account) as Account;
      return !account.allowNegative && (this.balances.get(leg.account) as Money).isNegative();
    });
    if (violator) {
      for (const { account, delta } of applied) {
        this.balances.set(account, (this.balances.get(account) as Money).subtract(delta));
      }
      throw new InsufficientBalanceError(
        `entry would take ${violator.account} negative, and it does not allow that`
      );
    }

    this.journal.push(entry);
    if (entry.idempotencyKey !== undefined) {
      this.byIdempotencyKey.set(entry.idempotencyKey, entry);
    }
    return entry;
  }

  /** Current signed normal balance (asset/expense: debit-positive; others credit-positive). */
  balance(accountId: string): Money {
    const cached = this.balances.get(accountId);
    if (!cached) throw new UnknownAccountError(`unknown account: ${accountId}`);
    return cached;
  }

  /** Balance as of a moment, recomputed from the journal. */
  balanceAt(accountId: string, at: Date): Money {
    if (!this.accounts.has(accountId)) {
      throw new UnknownAccountError(`unknown account: ${accountId}`);
    }
    return this.recompute(accountId, (entry) => entry.timestamp <= at);
  }

  /** Recompute a balance from the journal, ignoring the cache. Tests use this
   * to prove the cache can never disagree with the source of truth. */
  recomputeBalance(accountId: string): Money {
    if (!this.accounts.has(accountId)) {
      throw new UnknownAccountError(`unknown account: ${accountId}`);
    }
    return this.recompute(accountId, () => true);
  }

  /**
   * Every account's signed normal balance, plus proof the books balance:
   * total debits always equal total credits across the whole journal.
   */
  trialBalance(): { balances: Map<string, Money>; totalDebits: Money; totalCredits: Money } {
    let debits = Money.zero(this.currency);
    let credits = Money.zero(this.currency);
    for (const entry of this.journal) {
      for (const leg of entry.legs) {
        if (leg.side === "debit") debits = debits.add(leg.amount);
        else credits = credits.add(leg.amount);
      }
    }
    return { balances: new Map(this.balances), totalDebits: debits, totalCredits: credits };
  }

  /** Read-only view of the journal. */
  entries(): readonly JournalEntry[] {
    return this.journal;
  }

  // -------------------------------------------------------------------------

  private validate(input: EntryInput): void {
    if (input.legs.length < 2) {
      throw new InvalidEntryError("an entry needs at least two legs");
    }
    let debits = Money.zero(this.currency);
    let credits = Money.zero(this.currency);
    for (const leg of input.legs) {
      if (!this.accounts.has(leg.account)) {
        throw new UnknownAccountError(`unknown account: ${leg.account}`);
      }
      if (leg.amount.currency.code !== this.currency.code) {
        throw new CurrencyMismatchError(
          `leg on ${leg.account} is ${leg.amount.currency.code}; ledger is ${this.currency.code}`
        );
      }
      if (!leg.amount.isPositive()) {
        throw new InvalidEntryError(
          `leg amounts must be positive (got ${leg.amount.format()} on ${leg.account}); ` +
            `express direction with the side, not the sign`
        );
      }
      if (leg.side === "debit") debits = debits.add(leg.amount);
      else credits = credits.add(leg.amount);
    }
    if (!debits.equals(credits)) {
      throw new UnbalancedEntryError(
        `debits ${debits.format()} != credits ${credits.format()}`
      );
    }
  }

  private signedDelta(leg: Leg): Money {
    const account = this.accounts.get(leg.account) as Account;
    const increases = NORMAL_SIDE[account.type] === leg.side;
    return increases ? leg.amount : leg.amount.negate();
  }

  private recompute(accountId: string, include: (e: JournalEntry) => boolean): Money {
    let total = Money.zero(this.currency);
    for (const entry of this.journal) {
      if (!include(entry)) continue;
      for (const leg of entry.legs) {
        if (leg.account === accountId) total = total.add(this.signedDelta(leg));
      }
    }
    return total;
  }

  private sameContents(existing: JournalEntry, input: EntryInput): boolean {
    if (existing.description !== input.description) return false;
    if (existing.legs.length !== input.legs.length) return false;
    return existing.legs.every((leg, i) => {
      const other = input.legs[i];
      return (
        other !== undefined &&
        leg.account === other.account &&
        leg.side === other.side &&
        leg.amount.equals(other.amount)
      );
    });
  }
}
