import { DomainError } from './errors.js';

/** Deliberately finite trusted registry, mirrored by the currencies migration. */
export const currencyExponents = Object.freeze({ RUB: 2, USD: 2, EUR: 2, JPY: 0, KWD: 3 });
export type Currency = keyof typeof currencyExponents;
export const MAX_MINOR = 9223372036854775807n;
export interface MoneyJSON { minor: string; currency: string }
function currencyCode(value: unknown): Currency {
  if (typeof value !== 'string' || !Object.hasOwn(currencyExponents, value)) throw new DomainError('currency_mismatch');
  return value as Currency;
}
function bounded(value: bigint): bigint {
  if (value < 0n) throw new DomainError('invalid_money');
  if (value > MAX_MINOR) throw new DomainError('overflow');
  return value;
}
export class Money {
  private constructor(public readonly minor: bigint, public readonly currency: Currency) { Object.freeze(this); }
  static fromMinor(minor: unknown, currency: unknown): Money {
    const code = currencyCode(currency);
    if (typeof minor !== 'string' || !/^(0|[1-9][0-9]*)$/.test(minor)) throw new DomainError('invalid_money');
    // Bound the input before allocating a potentially huge bigint.
    if (minor.length > 19) throw new DomainError('overflow');
    return new Money(bounded(BigInt(minor)), code);
  }
  static fromDecimal(decimal: unknown, currency: unknown): Money {
    const code = currencyCode(currency);
    if (typeof decimal !== 'string' || !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(decimal)) throw new DomainError('invalid_money');
    const [whole, fraction = ''] = decimal.split('.');
    const exponent = currencyExponents[code];
    if (fraction.length > exponent) throw new DomainError('invalid_money');
    const digits = `${whole}${fraction.padEnd(exponent, '0')}`.replace(/^0+(?=\d)/, '');
    return Money.fromMinor(digits, code);
  }
  static fromJSON(value: MoneyJSON): Money { return Money.fromMinor(value.minor, value.currency); }
  toJSON(): MoneyJSON { return { minor: this.minor.toString(), currency: this.currency }; }
  equals(other: Money): boolean { return this.currency === other.currency && this.minor === other.minor; }
  add(other: Money): Money {
    this.sameCurrency(other);
    return new Money(bounded(this.minor + other.minor), this.currency);
  }
  multiply(quantity: number): Money {
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 2147483647) throw new DomainError('invalid_money');
    return new Money(bounded(this.minor * BigInt(quantity)), this.currency);
  }
  sameCurrency(other: Money): void {
    if (this.currency !== other.currency) throw new DomainError('currency_mismatch');
  }
}
export interface MoneyLine { name: string; quantity: number; unit_price: MoneyJSON; line_total: MoneyJSON; product_id: string; variant_id?: string }
/** No coercion, trimming, case folding, UUID parsing or numeric conversion of upstream IDs. */
export function externalId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new DomainError('state_conflict');
  return value;
}
/** An omitted breakdown means total is independently store-confirmed, not inferred. */
export function checkOrderMoney(lines: readonly MoneyLine[], total: MoneyJSON, explicitCharges?: readonly MoneyJSON[]): Money {
  const confirmed = Money.fromJSON(total);
  if (lines.length === 0) throw new DomainError('invalid_money');
  let sum = Money.fromMinor('0', confirmed.currency);
  for (const line of lines) {
    externalId(line.product_id);
    if (line.variant_id !== undefined) externalId(line.variant_id);
    const price = Money.fromJSON(line.unit_price);
    const lineTotal = Money.fromJSON(line.line_total);
    confirmed.sameCurrency(price); confirmed.sameCurrency(lineTotal);
    if (!price.multiply(line.quantity).equals(lineTotal)) throw new DomainError('invalid_money');
    sum = sum.add(lineTotal);
  }
  if (explicitCharges !== undefined) {
    for (const charge of explicitCharges) sum = sum.add(Money.fromJSON(charge));
    if (!sum.equals(confirmed)) throw new DomainError('invalid_money');
  }
  return confirmed;
}
