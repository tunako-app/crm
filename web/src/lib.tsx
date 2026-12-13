import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, useApi } from '@tunako/react';
import { type ReactNode, useEffect, useMemo, useRef } from 'react';

// ---- types: what the pages read from the API (openapi/crm.yaml) ----

export type Role = 'admin' | 'manager' | 'sales' | 'reader' | 'none';
export type ContactRole = 'decision_maker' | 'prescriber' | 'user' | 'other';

export interface Stage {
  id: string;
  name: string;
  probability: number;
  kind: 'open' | 'won' | 'lost';
  position: number;
  followUpTask: { title: string; dueInDays: number } | null;
  createDepositInvoice: boolean;
}
export interface Pipeline {
  id: string;
  name: string;
  stages: Stage[];
}
export interface Reason {
  id: string;
  name: string;
  active?: boolean;
}
export interface CustomField {
  id: string;
  object: string;
  key: string;
  label: string;
  type: 'text' | 'number' | 'date' | 'list' | 'checkbox';
  options?: string[];
  views: { record: boolean; list: boolean; mobile: boolean };
}
export interface Config {
  role: Role;
  teams: Array<{ id: string; name: string; role: Role }>;
  pipelines: Pipeline[];
  reasons: { win: Reason[]; loss: Reason[]; required: boolean };
  customFields: CustomField[];
  requireFollowUp?: boolean;
  unpaidBanner?: { enabled: boolean; afterDays: number };
  connectors: { invoicerr?: boolean; companyRegister?: boolean };
  apps: Record<string, boolean>;
}
export interface Unpaid {
  days: number;
  amount: number;
  currency: string;
  invoiceNumber?: string;
  url?: string;
}
export interface Account {
  id: string;
  urn: string;
  name: string;
  siren?: string | null;
  city?: string | null;
  ownerId: string;
  ownerName?: string;
  teamId: string;
  tags: string[];
  contactCount: number;
  openOpportunityCount: number;
  lastActivityAt?: string | null;
  unpaid?: Unpaid | null;
  customFields?: Record<string, string | number | boolean | null>;
  origin?: string;
  duplicateHint?: { otherId: string; otherName: string; reason: string } | null;
  vatNumber?: string | null;
  sector?: string | null;
  legalForm?: string | null;
  address?: Address;
  billingAddress?: Address;
  billingEmail?: string | null;
  phone?: string | null;
  website?: string | null;
  clientSince?: string | null;
  closedOpportunityCount?: number;
  driveFolderUrn?: string | null;
  invoicerrCustomerRef?: string | null;
  canEdit?: boolean;
}
export interface Address {
  line1?: string;
  line2?: string;
  postalCode?: string;
  city?: string;
  country?: string;
}
export interface Contact {
  id: string;
  urn: string;
  name: string;
  firstName?: string | null;
  lastName: string;
  jobTitle?: string | null;
  role?: ContactRole;
  accountId?: string | null;
  accountName?: string | null;
  accountUnpaid?: Unpaid | null;
  emails: Array<{ address: string; label?: string }>;
  phones: Array<{ number: string; label?: string }>;
  ownerId: string;
  ownerName?: string;
  tags: string[];
  customFields?: Record<string, string | number | boolean | null>;
  mailBookSynced?: boolean;
  openOpportunityCount?: number;
  lastActivityAt?: string | null;
  canEdit?: boolean;
}
export interface FollowUp {
  dueOn: string;
  dueTime?: string | null;
  action: 'call' | 'mail' | 'meeting' | 'other';
  title?: string | null;
  assigneeId?: string;
  overdueDays?: number;
  taskUrn?: string | null;
  inCalendar?: boolean;
}
export interface Opportunity {
  id: string;
  urn: string;
  name: string;
  accountId?: string | null;
  accountName?: string | null;
  mainContactName?: string | null;
  pipelineId: string;
  stageId: string;
  stageName: string;
  status: 'open' | 'won' | 'lost';
  amount: number;
  currency: string;
  probability: number;
  weighted: number;
  expectedCloseOn: string;
  closedOn?: string | null;
  ownerId: string;
  ownerName?: string;
  followUp?: FollowUp | null;
  lastActivityAt?: string | null;
}
export interface OpportunityDetail extends Opportunity {
  amountExclTax?: number | null;
  taxRatePercent?: number | null;
  product?: string | null;
  source?: string | null;
  stages: Array<{
    stageId: string;
    name: string;
    probability: number;
    state: 'done' | 'current' | 'upcoming';
    enteredOn?: string | null;
  }>;
  contacts: Array<{
    contactId: string;
    contactUrn: string;
    name: string;
    jobTitle?: string | null;
    role?: ContactRole;
    email?: string | null;
    phone?: string | null;
  }>;
  counts: Record<string, number>;
  reason?: string | null;
  reasonNote?: string | null;
  driveFolderUrn?: string | null;
  quote?: { number: string; version?: number; status: string; total?: number; currency?: string } | null;
  signRequestUrn?: string | null;
  canEdit?: boolean;
  warnings?: string[];
  customFields?: Record<string, string | number | boolean | null>;
}
export interface Lead {
  id: string;
  urn: string;
  status: 'open' | 'converted' | 'dismissed';
  source: 'form' | 'mail' | 'booking' | 'manual';
  sourceLabel?: string | null;
  name?: string | null;
  company?: string | null;
  email?: string | null;
  phone?: string | null;
  message?: string | null;
  appointmentAt?: string | null;
  receivedAt: string;
  ownerId: string;
}
export interface TimelineEntry {
  id: string;
  kind: string;
  at: string;
  title: string;
  excerpt?: string | null;
  actor?: { userId?: string | null; name: string } | null;
  subjectUrn?: string | null;
  readThrough?: boolean;
  matchedBy?: string | null;
  editable?: boolean;
}

// ---- API access: every query key starts with `crm`, so a write refreshes what is on screen ----

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export function useCrm() {
  const api = useApi('crm');
  return useMemo(() => {
    async function send<T>(method: Method, path: string, body?: unknown): Promise<T> {
      if (method === 'GET') return api.get<T>(path);
      if (method === 'POST') return api.post<T>(path, body);
      if (method === 'PUT') return api.put<T>(path, body);
      if (method === 'PATCH') return api.patch<T>(path, body);
      return api.del<T>(path);
    }
    /** A multipart upload. The kit's `request` forces a JSON content type, so the boundary is ours (platform candidate). */
    async function upload<T>(path: string, fields: Record<string, string>, file: File): Promise<T> {
      const boundary = `----crm${Math.random().toString(16).slice(2)}`;
      const head = Object.entries(fields)
        .map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)
        .join('');
      const fileHead = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name.replace(/"/g, '')}"\r\nContent-Type: ${file.type || 'text/csv'}\r\n\r\n`;
      const body = new Blob([head, fileHead, file, `\r\n--${boundary}--\r\n`]);
      const res = await api.request(path, {
        method: 'POST',
        body,
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      });
      const text = await res.text();
      const parsed = text ? JSON.parse(text) : undefined;
      if (!res.ok) throw new ApiError(res.status, parsed);
      return parsed as T;
    }
    /** Saves a CSV the API answers (an export, the rows in error). */
    async function download(path: string, name: string): Promise<void> {
      const res = await api.request(path);
      if (!res.ok) throw new ApiError(res.status, undefined);
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
    }
    return { send, upload, download };
  }, [api]);
}

export function useGet<T>(path: string | null, options: { enabled?: boolean; refetchMs?: number } = {}) {
  const crm = useCrm();
  return useQuery({
    queryKey: ['crm', path],
    queryFn: () => crm.send<T>('GET', path as string),
    enabled: path !== null && options.enabled !== false,
    refetchInterval: options.refetchMs,
  });
}

/** A write, then every `crm` query is read again. */
export function useAct<T = unknown, V = unknown>(
  method: Method,
  path: string | ((v: V) => string),
  body?: (v: V) => unknown,
) {
  const crm = useCrm();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: V) =>
      crm.send<T>(method, typeof path === 'function' ? path(v) : path, body ? body(v) : v),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['crm'] }),
  });
}

export const useConfigCrm = () => useGet<Config>('/api/config');

const CODES: Record<string, string> = {
  'reason-required': 'Un motif est obligatoire pour clore une opportunité.',
  'quotes-blocked': 'Création de devis bloquée : des factures sont impayées.',
  'no-connector': "Invoicerr n'est pas relié : un administrateur doit le configurer.",
  'no-billing-address': "Le compte n'a pas d'adresse de facturation.",
  'no-siren': "Le compte n'a pas de SIREN.",
  'in-use': 'Impossible : des éléments liés existent encore.',
  upstream: "L'application voisine n'a pas répondu.",
};

export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const b = err.body as { message?: string | string[]; code?: string } | string | undefined;
    if (typeof b === 'object' && b?.code && CODES[b.code]) return CODES[b.code];
    const m = typeof b === 'string' ? b : b?.message;
    return `${Array.isArray(m) ? m.join(' ; ') : (m ?? 'Erreur')} (${err.status})`;
  }
  return err instanceof Error ? err.message : String(err);
}

export const apiCode = (err: unknown): string | undefined =>
  err instanceof ApiError && typeof err.body === 'object' && err.body
    ? (err.body as { code?: string }).code
    : undefined;

export const apiBody = (err: unknown): any => (err instanceof ApiError ? err.body : undefined);

// ---- formatting ----

const nf = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 2 });
export const eur = (n: number, currency = 'EUR') =>
  currency === 'EUR' ? `${nf.format(n)} €` : `${nf.format(n)} ${currency}`;
export const dayLong = (d: string) =>
  new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString('fr-FR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
export const dayShort = (d: string) =>
  new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
export const dayFull = (d: string) =>
  new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString('fr-FR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
export const when = (iso: string) =>
  new Date(iso).toLocaleString('fr-FR', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
export const today = () => new Date().toISOString().slice(0, 10);
export const plusDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
export const initials = (name: string) =>
  name
    .split(/[\s.@]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join('');
export const ROLE_LABEL: Record<ContactRole, string> = {
  decision_maker: 'Décideur',
  prescriber: 'Prescripteur',
  user: 'Utilisateur',
  other: 'Autre',
};
export const ACTION_LABEL = {
  call: 'Appeler',
  mail: 'Écrire',
  meeting: 'Rendez-vous',
  other: 'Autre',
} as const;

// ---- small components ----

export function Avatar({ name, size = 28 }: { name: string; size?: number }) {
  return (
    <span
      className="cr-avatar"
      style={{ width: size, height: size, fontSize: size * 0.38 }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/** State is always a word, never a colour alone. */
export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`cr-badge cr-badge--${tone}`}>{children}</span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="cr-empty">{children}</p>;
}

export function ErrorLine({ error }: { error: unknown }) {
  return error ? (
    <p className="tk-error" role="alert">
      {errorText(error)}
    </p>
  ) : null;
}

export function Card({
  title,
  aside,
  children,
  tone,
  id,
}: {
  title?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  tone?: 'danger' | 'warning';
  id?: string;
}) {
  return (
    <section
      className={`cr-card ${tone ? `cr-card--${tone}` : ''}`}
      aria-labelledby={title && id ? id : undefined}
    >
      {(title || aside) && (
        <header className="cr-card__head">
          {title && <h2 id={id}>{title}</h2>}
          {aside && <div className="cr-card__aside">{aside}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function PageHead({
  title,
  sub,
  actions,
}: {
  title: ReactNode;
  sub?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="cr-pagehead">
      <div>
        <h1 className="cr-h1">{title}</h1>
        {sub && <p className="cr-sub">{sub}</p>}
      </div>
      {actions && <div className="cr-actions">{actions}</div>}
    </header>
  );
}

/** A label tied to its control: `htmlFor`/`id` are made here so every control is labelled. */
export function Field({
  label,
  children,
  hint,
  required,
}: {
  label: string;
  children: (id: string) => ReactNode;
  hint?: string;
  required?: boolean;
}) {
  const id = useRef(`f${Math.random().toString(36).slice(2, 8)}`).current;
  return (
    <div className="cr-field">
      <label htmlFor={id}>
        {label}
        {required && <span className="cr-req"> (obligatoire)</span>}
      </label>
      {children(id)}
      {hint && <p className="cr-hint">{hint}</p>}
    </div>
  );
}

/** A modal on the native <dialog>: focus goes in, Escape and the close button leave, focus returns. */
export function Modal({
  title,
  onClose,
  children,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => d?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`cr-modal ${wide ? 'cr-modal--wide' : ''}`}
      aria-labelledby="cr-modal-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <header className="cr-modal__head">
        <h2 id="cr-modal-title">{title}</h2>
        <button type="button" className="tk-btn tk-btn--ghost" aria-label="Fermer" onClick={onClose}>
          ✕
        </button>
      </header>
      {children}
    </dialog>
  );
}
