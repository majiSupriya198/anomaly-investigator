import { describe, expect, it } from 'vitest';
import { normalizePrice, pricesEqual } from '../src/core/normalize/price.js';

describe('normalizePrice', () => {
  it.each([
    ['114,99€', 114.99, 'EUR'],
    ['795,- €', 795, 'EUR'],       // real MM-DE page_value
    ['795€', 795, 'EUR'],
    ['870€', 870, 'EUR'],
    ['1.299,00 €', 1299, 'EUR'],
    ['1,299.00', 1299, null],
    ['€ 49.99', 49.99, 'EUR'],
    ['&euro;49,99', 49.99, 'EUR'],
    ['1.299', 1299, null],
    ['0,99 €', 0.99, 'EUR'],
  ])('%s → %d %s', (raw, amount, currency) => {
    const p = normalizePrice(raw);
    expect(p.kind).toBe('value');
    expect(p.amount).toBeCloseTo(amount as number, 2);
    expect(p.currency).toBe(currency);
  });

  it('distinguishes missing / null / empty / zero / unparseable', () => {
    expect(normalizePrice(undefined).kind).toBe('missing');
    expect(normalizePrice(null).kind).toBe('null');
    expect(normalizePrice('None').kind).toBe('null');      // Hub serialises Python None
    expect(normalizePrice('  ').kind).toBe('empty');
    expect(normalizePrice('0,00 €').kind).toBe('zero');
    expect(normalizePrice(0).kind).toBe('zero');
    expect(normalizePrice('Preis auf Anfrage').kind).toBe('unparseable');
  });

  it('flags signed loyalty-point style values', () => {
    expect(normalizePrice('+795').flags).toContain('signed');
  });

  it('compares with tolerance and currency', () => {
    expect(pricesEqual(normalizePrice('795,- €'), normalizePrice('795€'))).toBe(true);
    expect(pricesEqual(normalizePrice('795€'), normalizePrice('795 CHF'))).toBe(false);
    expect(pricesEqual(normalizePrice(null), normalizePrice('795€'))).toBeNull();
  });
});
