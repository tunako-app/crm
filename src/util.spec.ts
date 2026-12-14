import { describe, expect, it } from 'vitest';
import { decode, detectDelimiter, parseCsv } from './csv';
import {
  addMonths,
  cleanVat,
  isSiren,
  isVatNumber,
  lastDayOfMonth,
  normalizeName,
  withinOneEdit,
} from './util';

describe('small rules', () => {
  it('checks a SIREN with the Luhn sum', () => {
    expect(isSiren('552032534')).toBe(true);
    expect(isSiren('552032535')).toBe(false);
    expect(isSiren('12345')).toBe(false);
  });

  it('compares names to a letter, without case or accents', () => {
    expect(withinOneEdit(normalizeName('Café Zoé'), normalizeName('Cafe Zoe'))).toBe(true);
    expect(withinOneEdit('atelier morel', 'atelier morell')).toBe(true);
    expect(withinOneEdit('atelier morel', 'atelier moral x')).toBe(false);
    expect(withinOneEdit('abc', 'axc')).toBe(true);
    expect(withinOneEdit('abc', 'xyz')).toBe(false);
  });

  it('reads VAT numbers and months', () => {
    expect(isVatNumber('FR 12 345 678 901')).toBe(true);
    expect(isVatNumber('12345')).toBe(false);
    expect(cleanVat('fr12 345.678 901')).toBe('FR12345678901');
    expect(addMonths('2026-11', 3)).toBe('2027-02');
    expect(lastDayOfMonth('2028-02')).toBe('2028-02-29');
  });
});

describe('csv', () => {
  it('detects the separator and parses quotes and line breaks', () => {
    expect(detectDelimiter('a;b;c\n1,2,3')).toBe(';');
    expect(detectDelimiter('a,b,c')).toBe(',');
    expect(parseCsv('a;b\n"x;y";"he said ""hi""\nthere"\n\n', ';')).toEqual([
      ['a', 'b'],
      ['x;y', 'he said "hi"\nthere'],
    ]);
  });

  it('decodes UTF-8 with a BOM and falls back to Windows-1252', () => {
    expect(decode(Buffer.from('﻿é', 'utf8'))).toEqual({ text: 'é', encoding: 'utf-8' });
    expect(decode(Buffer.from('é', 'latin1'))).toEqual({ text: 'é', encoding: 'windows-1252' });
  });
});
