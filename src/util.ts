import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import type { QueryResult, QueryResultRow } from 'pg';

/** Anything that runs a query: the pool (`Db`) or the client of a transaction. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>>;
}

export const newId = (): string => randomUUID();

// ---- request validation: a few plain checks, no schema library ----

export function bad(message: string): never {
  throw new BadRequestException(message);
}

export type Body = Record<string, unknown>;

export function asBody(value: unknown): Body {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return bad('a JSON object is expected');
  return value as Body;
}

export function str(b: Body, key: string, required = false): string | undefined {
  const v = b[key];
  if (v === undefined || v === null) return required ? bad(`${key} is required`) : undefined;
  if (typeof v !== 'string' || (required && v.trim() === '')) return bad(`${key} must be a non-empty string`);
  return v.trim();
}

export function oneOf<T extends string>(
  b: Body,
  key: string,
  allowed: readonly T[],
  required = false,
): T | undefined {
  const v = b[key];
  if (v === undefined || v === null) return required ? bad(`${key} is required`) : undefined;
  if (typeof v !== 'string' || !allowed.includes(v as T))
    return bad(`${key} must be one of ${allowed.join(', ')}`);
  return v as T;
}

export function bool(b: Body, key: string): boolean | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') return bad(`${key} must be true or false`);
  return v;
}

export function num(b: Body, key: string, required = false): number | undefined {
  const v = b[key];
  if (v === undefined || v === null) return required ? bad(`${key} is required`) : undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) return bad(`${key} must be a number`);
  return v;
}

export function date(b: Body, key: string, required = false): string | undefined {
  const v = str(b, key, required);
  if (v === undefined) return undefined;
  if (!isDay(v)) return bad(`${key} must be a date (YYYY-MM-DD)`);
  return v;
}

export function strings(b: Body, key: string): string[] | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
    return bad(`${key} must be a list of strings`);
  return v as string[];
}

/** True when the key is present in the body, even as null (a PATCH clears a field with null). */
export const has = (b: Body, key: string): boolean => key in b;

// ---- calendar days as 'YYYY-MM-DD' strings, computed in UTC so no time zone moves them ----

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isDay(s: string): boolean {
  if (!DAY_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export const dayOf = (d: Date): string => d.toISOString().slice(0, 10);

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return dayOf(d);
}

export const round1 = (n: number): number => Math.round(n * 100) / 100;

// ---- shared small helpers of this app ----

export function forbidden(message: string = 'not allowed'): never {
  throw new ForbiddenException(message);
}

export function missing(message: string = 'not found'): never {
  throw new NotFoundException(message);
}

export function conflict(message: string): never {
  throw new ConflictException(message);
}

/** A page cursor is the offset, in text: opaque to the client, trivial to decode. */
export const cursorOf = (offset: number): string => Buffer.from(String(offset)).toString('base64url');
export const offsetOf = (cursor?: string): number => {
  const n = Number(cursor ? Buffer.from(cursor, 'base64url').toString() : 0);
  return Number.isInteger(n) && n >= 0 ? n : 0;
};

export const EMAIL = /^[^\s@<>()"]+@[^\s@<>()"]+\.[^\s@<>()"]+$/;
export const isEmail = (s: unknown): s is string => typeof s === 'string' && EMAIL.test(s);

/** An error with a stable `code` the screens can test, next to the human `message`. */
export function fail(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new HttpException({ statusCode: status, code, message, ...extra }, status);
}

export const unprocessable = (code: string, message: string): never => fail(422, code, message);

export function nonEmpty(v: string | null | undefined): string | null {
  const t = typeof v === 'string' ? v.trim() : '';
  return t === '' ? null : t;
}

/** `Verdier  Menuiseries` and `verdier menuiseries` are the same name for the duplicate check. */
export const normalizeName = (name: string): string =>
  name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** Is the distance between two strings at most one edit (a letter added, removed or changed)? */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i);
}

/** A SIREN is nine digits that pass the Luhn check. */
export function isSiren(s: string): boolean {
  if (!/^[0-9]{9}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let d = Number(s[8 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** `FR` and 11 digits for France, two letters and 2 to 12 alphanumerics elsewhere: the shape only. */
export const isVatNumber = (s: string): boolean => /^[A-Z]{2}[0-9A-Z]{2,12}$/.test(s.replace(/[\s.]/g, ''));

export const cleanVat = (s: string): string => s.replace(/[\s.]/g, '').toUpperCase();

export const money = (n: number | string): number => Math.round(Number(n) * 100) / 100;

/** The first of the month of a `YYYY-MM-DD` day, and `YYYY-MM` of it. */
export const monthOf = (day: string): string => day.slice(0, 7);

export function addMonths(month: string, n: number): string {
  const d = new Date(`${month}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
}

export const lastDayOfMonth = (month: string): string => {
  const d = new Date(`${addMonths(month, 1)}-01T00:00:00Z`);
  d.setUTCDate(0);
  return dayOf(d);
};

/** A semicolon CSV line, quoted when a cell needs it. */
export const csvLine = (cells: Array<string | number | null | undefined>): string =>
  cells
    .map((c) => {
      const t = c === null || c === undefined ? '' : String(c);
      return /[;"\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
    })
    .join(';');

/** A WHERE clause built piece by piece: `w.and('owner_id = ?', id)` numbers the placeholders itself. */
export class Where {
  readonly params: unknown[] = [];
  private readonly parts: string[] = [];

  and(clause: string, ...values: unknown[]): this {
    let i = 0;
    this.parts.push(clause.replace(/\?/g, () => `$${this.params.push(values[i++])}`));
    return this;
  }

  /** `WHERE ...`, or nothing. */
  get sql(): string {
    return this.parts.length ? `WHERE ${this.parts.join(' AND ')}` : '';
  }
}

/** Work that must wait for the commit (OpenFGA tuples, Drive folders, Mail mirrors): collected, then run in order. */
export class After {
  private readonly fns: Array<() => Promise<void>> = [];

  add(fn: () => Promise<void>): void {
    this.fns.push(fn);
  }

  async run(): Promise<void> {
    for (const fn of this.fns) await fn();
  }
}

export const clampLimit = (v: unknown, fallback = 25, max = 100): number => {
  const n = Number(v ?? fallback);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
};

export function page<T>(rows: T[], offset: number, limit: number): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? cursorOf(offset + limit) : null };
}
