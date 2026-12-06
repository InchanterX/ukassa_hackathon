import { describe, expect, it } from 'vitest';
import { checkOrderMoney, externalId, MAX_MINOR, Money } from './money.js';
import { fingerprint } from './fingerprint.js';
const rub = (minor: string) => ({ minor, currency: 'RUB' });
describe('exact money and opaque IDs', () => {
  it('converts decimals without floating point and serializes integer strings', () => {
    expect(Money.fromDecimal('90071992547409.93', 'RUB').toJSON()).toEqual(rub('9007199254740993'));
    expect(JSON.stringify(Money.fromDecimal('0.01', 'RUB'))).toBe('{"minor":"1","currency":"RUB"}');
    expect(Money.fromDecimal('12.3', 'RUB').minor).toBe(1230n);
    expect(Money.fromDecimal('1.234', 'KWD').minor).toBe(1234n);
    expect(Money.fromDecimal('12', 'JPY').minor).toBe(12n);
    expect(Money.fromDecimal('92233720368547758.07', 'RUB').minor).toBe(MAX_MINOR);
  });
  it.each(['0.001','1.230','-1','1e2',' 1','+1','01','1.','NaN','Infinity'])('rejects malformed or excessive precision %s', value => {
    expect(() => Money.fromDecimal(value, 'RUB')).toThrow();
  });
  it('rejects unknown currency, numbers, invalid minor and overflow', () => {
    for (const code of ['XXX', 'rub', 'toString', '__proto__']) expect(() => Money.fromDecimal('1', code)).toThrow('currency_mismatch');
    expect(() => Money.fromDecimal(0.1, 'RUB')).toThrow('invalid_money');
    expect(() => Money.fromDecimal('1.0', 'JPY')).toThrow('invalid_money');
    for (const value of ['01', '-1', '1.2', '', 1]) expect(() => Money.fromMinor(value, 'RUB')).toThrow('invalid_money');
    expect(() => Money.fromDecimal('92233720368547758.08', 'RUB')).toThrow('overflow');
    expect(() => Money.fromMinor(MAX_MINOR.toString(), 'RUB').add(Money.fromMinor('1', 'RUB'))).toThrow('overflow');
    expect(() => Money.fromMinor(MAX_MINOR.toString(), 'RUB').multiply(2)).toThrow('overflow');
    expect(() => Money.fromMinor('1','RUB').add(Money.fromMinor('1','USD'))).toThrow('currency_mismatch');
  });
  it('checks line arithmetic and an explicit fulfillment charge without inventing a breakdown', () => {
    const lines = [{ product_id: '0001 ', name: 'Test item', quantity: 3, unit_price: rub('123'), line_total: rub('369') }];
    expect(checkOrderMoney(lines, rub('419'), [rub('50')]).minor).toBe(419n);
    expect(checkOrderMoney(lines, rub('419')).minor).toBe(419n);
    expect(() => checkOrderMoney(lines, rub('420'), [rub('50')])).toThrow('invalid_money');
    expect(() => checkOrderMoney([{ ...lines[0], quantity: 2 }], rub('369'))).toThrow('invalid_money');
    expect(() => checkOrderMoney(lines, { minor:'369', currency:'USD' })).toThrow('currency_mismatch');
    for (const quantity of [0,-1,1.2,Number.MAX_SAFE_INTEGER]) expect(() => Money.fromMinor('1','RUB').multiply(quantity)).toThrow();
  });
  it('preserves every external ID byte and canonicalizes argument ordering', () => {
    for (const id of [' 000123 ', 'PAY/Ä?A', '001', 'null']) expect(externalId(id)).toBe(id);
    expect(() => externalId(123)).toThrow();
    expect(fingerprint({ b: 2, a: '001' })).toBe(fingerprint({ a: '001', b: 2 }));
    expect(fingerprint({ a: '001' })).not.toBe(fingerprint({ a: '1' }));
  });
});
