import { useQuery } from '@tanstack/react-query';
import { RefChip, useApi, useConfig, useDirectory } from '@tunako/react';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import {
  ACTION_LABEL,
  Avatar,
  Badge,
  Card,
  type Contact,
  type ContactRole,
  dayFull,
  dayLong,
  Empty,
  ErrorLine,
  eur,
  Field,
  type FollowUp,
  Modal,
  type OpportunityDetail,
  plusDays,
  ROLE_LABEL,
  type TimelineEntry,
  useAct,
  useConfigCrm,
  useGet,
  when,
} from '../lib';
import { ReasonModal } from './pipeline';

interface QuotePanel {
  connected: boolean;
  canCreate: boolean;
  blocked: { reason: string; message: string } | null;
  quote: {
    number: string;
    version: number;
    status: string;
    total: number;
    currency: string;
    url: string;
    title?: string;
    validUntil?: string | null;
  } | null;
  validation: {
    status: 'requested' | 'approved' | 'refused';
    requestedBy: string;
    requestedAt: string;
    note?: string | null;
    approverId: string;
    decidedBy?: string | null;
    decidedAt?: string | null;
    comment?: string | null;
  } | null;
  signature: { requestUrn: string; status: string } | null;
  depositInvoice: { ref: string; number: string | null; url: string } | null;
}

const KIND_LABEL: Record<string, string> = {
  mail: 'Mail',
  meeting: 'Réunion',
  call: "Note d'appel",
  note: 'Note',
  visit: 'Visite',
  task: 'Tâche',
  document: 'Document',
  quote: 'Devis',
  signature: 'Signature',
  invoice: 'Facture',
  stage: "Changement d'étape",
  system: 'Système',
};
const TABS: Array<[string, string, string[]]> = [
  ['all', 'Tout', []],
  ['mail', 'Mails', ['mail']],
  ['meeting', 'Réunions', ['meeting']],
  ['notes', 'Appels et notes', ['call', 'note', 'visit']],
  ['task', 'Tâches', ['task']],
  ['document', 'Documents', ['document']],
];
const QUOTE_TONE: Record<string, 'neutral' | 'info' | 'success' | 'warning' | 'danger'> = {
  draft: 'neutral',
  validated: 'success',
  sent: 'info',
  signed: 'success',
  refused: 'danger',
  expired: 'warning',
};
const QUOTE_LABEL: Record<string, string> = {
  draft: 'Brouillon',
  validated: 'Validé en interne',
  sent: 'Envoyé',
  signed: 'Signé',
  refused: 'Refusé',
  expired: 'Expiré',
};

/** The timeline of a record with the quick note on top: shared by the account, the contact and the opportunity. */
export function Timeline({ urn, canNote, limit = 12 }: { urn: string; canNote: boolean; limit?: number }) {
  const [tab, setTab] = useState('all');
  const [more, setMore] = useState(false);
  const [kind, setKind] = useState('note');
  const [text, setText] = useState('');
  const kinds = TABS.find((t) => t[0] === tab)?.[2] ?? [];
  const tl = useGet<{ items: TimelineEntry[]; counts: Record<string, number>; unavailable?: string[] }>(
    `/api/timeline?recordUrn=${encodeURIComponent(urn)}&limit=${more ? 100 : limit}${kinds.length ? `&kinds=${kinds.join(',')}` : ''}`,
  );
  const add = useAct('POST', '/api/activities', () => ({ recordUrn: urn, kind, text }));
  const counts = tl.data?.counts ?? {};
  const countOf = (ks: string[]) =>
    ks.length ? ks.reduce((n, k) => n + (counts[k] ?? 0), 0) : (counts.all ?? 0);
  return (
    <Card
      title="Ligne de temps"
      id={`tl-${urn}`}
      aside={<span>{counts.all ?? 0} événements, du plus récent au plus ancien</span>}
    >
      {canNote && (
        <form
          className="cr-quote"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!text.trim()) return;
            await add.mutateAsync(undefined);
            setText('');
          }}
        >
          <Field label="Note rapide">
            {(id) => (
              <textarea
                id={id}
                rows={2}
                placeholder="Compte rendu d'appel, visite, remarque…"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            )}
          </Field>
          <div className="cr-actions">
            <select aria-label="Type de note" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="note">Note</option>
              <option value="call">Appel</option>
              <option value="visit">Visite</option>
            </select>
            <button type="submit" className="tk-btn tk-btn--primary" disabled={add.isPending}>
              Enregistrer la note
            </button>
          </div>
          <ErrorLine error={add.error} />
        </form>
      )}
      <div className="cr-chips" role="group" aria-label="Filtrer la ligne de temps">
        {TABS.map(([key, label, ks]) => (
          <button
            key={key}
            type="button"
            className="cr-chip"
            aria-pressed={tab === key}
            onClick={() => setTab(key)}
          >
            {label} {countOf(ks)}
          </button>
        ))}
      </div>
      {tl.data?.unavailable?.length ? (
        <p className="cr-hint">Certaines sources n'ont pas répondu : {tl.data.unavailable.join(', ')}.</p>
      ) : null}
      {tl.data && tl.data.items.length === 0 ? (
        <Empty>Rien pour le moment.</Empty>
      ) : (
        <ol className="cr-timeline">
          {tl.data?.items.map((e) => (
            <li key={e.id}>
              <span className="icon" aria-hidden="true">
                {(KIND_LABEL[e.kind] ?? e.kind).slice(0, 2)}
              </span>
              <div>
                <div className="meta">
                  <Badge>{KIND_LABEL[e.kind] ?? e.kind}</Badge> {when(e.at)}
                  {e.actor ? ` · ${e.actor.name}` : ''}
                </div>
                <div className="title">{e.title}</div>
                {e.excerpt && <div>{e.excerpt}</div>}
                {e.readThrough && e.matchedBy && (
                  <div className="cr-hint">Rattaché automatiquement par adresse ({e.matchedBy})</div>
                )}
                {e.subjectUrn && <RefChip urn={e.subjectUrn} />}
              </div>
            </li>
          ))}
        </ol>
      )}
      {!more && (tl.data?.items.length ?? 0) >= limit && (
        <button type="button" className="tk-btn tk-btn--ghost" onClick={() => setMore(true)}>
          Afficher les événements plus anciens
        </button>
      )}
    </Card>
  );
}

function EditModal({ o, onClose }: { o: OpportunityDetail; onClose: () => void }) {
  const [f, setF] = useState({
    name: o.name,
    amount: String(o.amount),
    tax: o.taxRatePercent == null ? '' : String(o.taxRatePercent),
    probability: String(o.probability),
    close: o.expectedCloseOn,
    product: o.product ?? '',
    source: o.source ?? '',
  });
  const save = useAct('PATCH', `/api/opportunities/${o.id}`, () => ({
    name: f.name,
    amount: Number(f.amount.replace(',', '.')),
    taxRatePercent: f.tax === '' ? null : Number(f.tax.replace(',', '.')),
    probability: Number(f.probability),
    expectedCloseOn: f.close,
    product: f.product || null,
    source: f.source || null,
  }));
  return (
    <Modal title="Modifier l'opportunité" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await save.mutateAsync(undefined);
            onClose();
          } catch {
            /* shown below */
          }
        }}
      >
        <Field label="Nom" required>
          {(id) => (
            <input
              id={id}
              className="tk-input"
              required
              value={f.name}
              onChange={(e) => setF({ ...f, name: e.target.value })}
            />
          )}
        </Field>
        <div className="cr-grid2">
          <Field label="Montant TTC (€)">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                inputMode="decimal"
                value={f.amount}
                onChange={(e) => setF({ ...f, amount: e.target.value })}
              />
            )}
          </Field>
          <Field label="Taux de TVA (%)">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                inputMode="decimal"
                value={f.tax}
                onChange={(e) => setF({ ...f, tax: e.target.value })}
              />
            )}
          </Field>
          <Field label="Probabilité (%)">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                inputMode="numeric"
                value={f.probability}
                onChange={(e) => setF({ ...f, probability: e.target.value })}
              />
            )}
          </Field>
          <Field label="Clôture prévue">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                type="date"
                value={f.close}
                onChange={(e) => setF({ ...f, close: e.target.value })}
              />
            )}
          </Field>
          <Field label="Produit">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.product}
                onChange={(e) => setF({ ...f, product: e.target.value })}
              />
            )}
          </Field>
          <Field label="Source">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.source}
                onChange={(e) => setF({ ...f, source: e.target.value })}
              />
            )}
          </Field>
        </div>
        <ErrorLine error={save.error} />
        <div className="cr-modal__foot">
          <button type="button" className="tk-btn" onClick={onClose}>
            Annuler
          </button>
          <button type="submit" className="tk-btn tk-btn--primary" disabled={save.isPending}>
            Enregistrer
          </button>
        </div>
      </form>
    </Modal>
  );
}

function FollowUpCard({ o }: { o: OpportunityDetail }) {
  const f = o.followUp;
  const [dueOn, setDueOn] = useState(f?.dueOn ?? plusDays(2));
  const [dueTime, setDueTime] = useState(f?.dueTime ?? '');
  const [action, setAction] = useState<FollowUp['action']>(f?.action ?? 'call');
  const [title, setTitle] = useState(f?.title ?? '');
  const save = useAct<FollowUp>('PUT', `/api/opportunities/${o.id}/follow-up`, () => ({
    dueOn,
    dueTime: dueTime || null,
    action,
    ...(title ? { title } : {}),
  }));
  const clear = useAct('DELETE', `/api/opportunities/${o.id}/follow-up`);
  const open = o.status === 'open';
  return (
    <Card title="Prochaine relance" id="follow-up" aside={<Badge tone="warning">Obligatoire</Badge>}>
      {!f && open && <Badge tone="danger">Pas de relance</Badge>}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          await save.mutateAsync(undefined).catch(() => undefined);
        }}
      >
        <div className="cr-grid2">
          <Field label="Date" required>
            {(id) => (
              <input
                id={id}
                className="tk-input"
                type="date"
                required
                disabled={!open}
                value={dueOn}
                onChange={(e) => setDueOn(e.target.value)}
              />
            )}
          </Field>
          <Field label="Heure">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                type="time"
                disabled={!open}
                value={dueTime}
                onChange={(e) => setDueTime(e.target.value)}
              />
            )}
          </Field>
        </div>
        <Field label="Action prévue">
          {(id) => (
            <select
              id={id}
              disabled={!open}
              value={action}
              onChange={(e) => setAction(e.target.value as FollowUp['action'])}
            >
              {Object.entries(ACTION_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Titre de la tâche" hint="Par défaut : l'action et le contact principal">
          {(id) => (
            <input
              id={id}
              className="tk-input"
              disabled={!open}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          )}
        </Field>
        {f?.inCalendar && <Badge tone="success">Ajoutée à l'agenda Mail du responsable</Badge>}
        {f && !f.taskUrn && <p className="cr-hint">Tasks n'est pas activé : la relance reste dans le CRM.</p>}
        <ErrorLine error={save.error ?? clear.error} />
        {open && (
          <div className="cr-actions">
            <button type="submit" className="tk-btn tk-btn--primary" disabled={save.isPending}>
              Enregistrer la relance
            </button>
            {f && (
              <button type="button" className="tk-btn" onClick={() => clear.mutate(undefined)}>
                Retirer la relance
              </button>
            )}
          </div>
        )}
      </form>
    </Card>
  );
}

function ContactsCard({ o }: { o: OpportunityDetail }) {
  const mail = useConfig().apps.mail;
  const available = useGet<{ items: Contact[] }>(
    o.accountId ? `/api/contacts?accountId=${o.accountId}&limit=100` : null,
  );
  const [adding, setAdding] = useState('');
  const [role, setRole] = useState<ContactRole>('decision_maker');
  const setContacts = useAct(
    'PUT',
    `/api/opportunities/${o.id}/contacts`,
    (v: Array<{ contactId: string; role?: ContactRole }>) => v,
  );
  const current = o.contacts.map((c) => ({ contactId: c.contactId, role: c.role }));
  const free = available.data?.items.filter((c) => !o.contacts.some((x) => x.contactId === c.id)) ?? [];
  return (
    <Card title="Contacts de l'opportunité" id="opp-contacts">
      {o.contacts.length === 0 ? (
        <Empty>Aucun contact : ce sont eux que Sign propose comme signataires.</Empty>
      ) : (
        <ul className="cr-rows">
          {o.contacts.map((c) => (
            <li key={c.contactId}>
              <Avatar name={c.name} />
              <div className="grow">
                <Link to={`/contacts/${c.contactId}`}>
                  <strong>{c.name}</strong>
                </Link>{' '}
                {c.role && <Badge tone="success">{ROLE_LABEL[c.role]}</Badge>}
                <div className="cr-label">{[c.jobTitle, c.email, c.phone].filter(Boolean).join(' · ')}</div>
              </div>
              {c.email && mail && (
                <a
                  className="tk-btn"
                  href={`${mail}/compose?to=${encodeURIComponent(c.email)}&subject=${encodeURIComponent(o.accountName ?? o.name)}`}
                >
                  Écrire
                </a>
              )}
              <button
                type="button"
                className="tk-btn tk-btn--ghost"
                aria-label={`Retirer ${c.name}`}
                onClick={() => setContacts.mutate(current.filter((x) => x.contactId !== c.contactId))}
              >
                Retirer
              </button>
            </li>
          ))}
        </ul>
      )}
      {o.accountId && free.length > 0 && (
        <div className="cr-actions">
          <select aria-label="Contact à ajouter" value={adding} onChange={(e) => setAdding(e.target.value)}>
            <option value="">Ajouter un contact…</option>
            {free.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Rôle du contact"
            value={role}
            onChange={(e) => setRole(e.target.value as ContactRole)}
          >
            {Object.entries(ROLE_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="tk-btn"
            disabled={!adding}
            onClick={() =>
              setContacts.mutate([...current, { contactId: adding, role }], {
                onSuccess: () => setAdding(''),
              })
            }
          >
            Ajouter
          </button>
        </div>
      )}
      <ErrorLine error={setContacts.error} />
    </Card>
  );
}

function QuoteCard({ o }: { o: OpportunityDetail }) {
  const cfg = useConfig();
  const { people, nameOf } = useDirectory();
  const panel = useGet<QuotePanel>(`/api/opportunities/${o.id}/quote`);
  const create = useAct('POST', `/api/opportunities/${o.id}/quote`, () => ({}));
  const validate = useAct(
    'POST',
    `/api/opportunities/${o.id}/quote/validation`,
    (v: { approverId: string; note: string }) => v,
  );
  const decide = useAct(
    'POST',
    `/api/opportunities/${o.id}/quote/validation/decision`,
    (v: { decision: 'approved' | 'refused'; comment?: string }) => v,
  );
  const sign = useAct<{ signUrl: string }>('POST', `/api/opportunities/${o.id}/quote/signature`);
  const deposit = useAct('POST', `/api/opportunities/${o.id}/deposit-invoice`);
  const [approver, setApprover] = useState('');
  const [note, setNote] = useState('');
  const p = panel.data;
  if (!p?.connected) {
    return (
      <Card title="Devis" aside="Géré dans Invoicerr" id="quote">
        <Empty>
          Invoicerr n'est pas relié : pas de devis depuis le CRM. Les devis existants restent dans Invoicerr.
        </Empty>
      </Card>
    );
  }
  const q = p.quote;
  const v = p.validation;
  const signed = p.signature?.status === 'signed';
  return (
    <>
      <Card title="Devis" aside="Géré dans Invoicerr" id="quote">
        {q ? (
          <div className="cr-quote">
            <strong>
              Devis {q.number}, version {q.version}
            </strong>
            <div className="cr-label">{q.title}</div>
            <div>
              <strong>{eur(q.total, q.currency)}</strong> TTC
            </div>
            <Badge tone={QUOTE_TONE[o.quote?.status ?? 'draft']}>
              {QUOTE_LABEL[o.quote?.status ?? 'draft']}
            </Badge>{' '}
            {p.signature && (
              <Badge tone={signed ? 'success' : 'warning'}>{signed ? 'Signé' : 'Non signé'}</Badge>
            )}
            {q.validUntil && <div className="cr-label">Valable jusqu'au {dayFull(q.validUntil)}</div>}
          </div>
        ) : (
          <Empty>Pas encore de devis.</Empty>
        )}
        {p.blocked && <Badge tone="danger">{p.blocked.message}</Badge>}
        <div className="cr-actions">
          {!q && (
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              disabled={!p.canCreate || create.isPending}
              onClick={() => create.mutate(undefined)}
            >
              Créer un devis dans Invoicerr
            </button>
          )}
          {q && cfg.enabled.includes('sign') && !signed && (
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              disabled={sign.isPending || (v !== null && v.status !== 'approved')}
              onClick={() =>
                sign.mutate(undefined, { onSuccess: (r) => window.open(r.signUrl, '_blank', 'noopener') })
              }
            >
              Envoyer pour signature
            </button>
          )}
          {q && (
            <a className="tk-btn" href={q.url} target="_blank" rel="noreferrer">
              Ouvrir dans Invoicerr
            </a>
          )}
          {o.status === 'won' && q && !p.depositInvoice && (
            <button type="button" className="tk-btn" onClick={() => deposit.mutate(undefined)}>
              Créer la facture d'acompte
            </button>
          )}
        </div>
        {p.depositInvoice && (
          <p className="cr-label">
            Facture d'acompte : <a href={p.depositInvoice.url}>{p.depositInvoice.number ?? 'brouillon'}</a>
          </p>
        )}
        <p className="cr-hint">
          Le devis figé en PDF part dans Sign. À la signature, l'opportunité passe en Gagnée et le PDF signé
          est classé dans Drive.
        </p>
        <ErrorLine error={create.error ?? sign.error ?? deposit.error} />
      </Card>
      {q && (
        <Card
          title="Validation interne"
          id="validation"
          aside={
            v ? (
              <Badge
                tone={v.status === 'approved' ? 'success' : v.status === 'refused' ? 'danger' : 'warning'}
              >
                {v.status === 'approved' ? 'Validé' : v.status === 'refused' ? 'Refusé' : 'En attente'}
              </Badge>
            ) : undefined
          }
        >
          {v ? (
            <ul className="cr-rows">
              <li>
                <div className="grow">
                  <strong>Demande envoyée par {nameOf(v.requestedBy)}</strong>
                  <div className="cr-label">
                    {when(v.requestedAt)}
                    {v.note ? ` · ${v.note}` : ''}
                  </div>
                </div>
              </li>
              {v.decidedBy && (
                <li>
                  <div className="grow">
                    <strong>
                      {v.status === 'approved' ? 'Validé' : 'Refusé'} par {nameOf(v.decidedBy)}
                    </strong>
                    <div className="cr-label">
                      {v.decidedAt ? when(v.decidedAt) : ''}
                      {v.comment ? ` · « ${v.comment} »` : ''}
                    </div>
                  </div>
                </li>
              )}
            </ul>
          ) : (
            <p className="cr-hint">Faites valider le devis par la direction avant de l'envoyer.</p>
          )}
          {v?.status === 'requested' && (
            <div className="cr-actions">
              <button
                type="button"
                className="tk-btn tk-btn--primary"
                onClick={() => decide.mutate({ decision: 'approved' })}
              >
                Valider
              </button>
              <button
                type="button"
                className="tk-btn"
                onClick={() => {
                  const comment = window.prompt('Motif du refus');
                  if (comment) decide.mutate({ decision: 'refused', comment });
                }}
              >
                Refuser
              </button>
            </div>
          )}
          {(!v || v.status !== 'requested') && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                validate.mutate({ approverId: approver, note });
              }}
            >
              <Field label="Valideur">
                {(id) => (
                  <select id={id} required value={approver} onChange={(e) => setApprover(e.target.value)}>
                    <option value="">Choisir…</option>
                    {people.map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field label="Note pour le valideur">
                {(id) => (
                  <input
                    id={id}
                    className="tk-input"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                )}
              </Field>
              <button type="submit" className="tk-btn">
                Demander la validation
              </button>
            </form>
          )}
          <ErrorLine error={validate.error ?? decide.error} />
        </Card>
      )}
    </>
  );
}

function TasksCard({ urn }: { urn: string }) {
  const cfg = useConfig();
  const tasks = useApi('tasks');
  const on = cfg.enabled.includes('tasks');
  const list = useQuery({
    queryKey: ['crm', 'tasks', urn],
    enabled: on,
    queryFn: () =>
      tasks.get<
        | { items?: Array<{ id: string; urn: string; title: string; dueOn?: string | null; status: string }> }
        | Array<{ id: string; urn: string; title: string; dueOn?: string | null; status: string }>
      >(`/api/tasks?linked=${encodeURIComponent(urn)}`),
  });
  if (!on) return null;
  const rows = (Array.isArray(list.data) ? list.data : (list.data?.items ?? [])).filter(
    (t) => t.status !== 'done',
  );
  return (
    <Card title="Tâches" id="tasks" aside={`${rows.length} ouvertes`}>
      {rows.length === 0 ? (
        <Empty>Aucune tâche ouverte.</Empty>
      ) : (
        <ul className="cr-rows">
          {rows.map((t) => (
            <li key={t.id}>
              <div className="grow">
                <RefChip urn={t.urn} />
                {t.dueOn && <div className="cr-label">pour le {dayFull(t.dueOn)}</div>}
              </div>
            </li>
          ))}
        </ul>
      )}
      <a className="tk-btn tk-btn--ghost" href={`${cfg.apps.tasks}/?linked=${encodeURIComponent(urn)}`}>
        Ouvrir dans Tasks
      </a>
    </Card>
  );
}

export function OpportunityPage() {
  const { id } = useParams();
  const o = useGet<OpportunityDetail>(`/api/opportunities/${id}`);
  const cfg = useConfig();
  const config = useConfigCrm();
  const [editing, setEditing] = useState(false);
  const [closing, setClosing] = useState<'won' | 'lost' | null>(null);
  if (o.isLoading) return <Empty>Chargement…</Empty>;
  if (!o.data) return <Empty>Cette opportunité n'est pas accessible.</Empty>;
  const x = o.data;
  const stages = config.data?.pipelines.find((p) => p.id === x.pipelineId)?.stages ?? [];
  const final = (kind: 'won' | 'lost') => stages.find((s) => s.kind === kind);
  const contact = x.contacts[0];
  const drive = cfg.apps.drive;
  return (
    <>
      <p className="cr-crumbs">
        <Link to="/opportunities">Opportunités</Link> ›{' '}
        {x.accountId ? <Link to={`/accounts/${x.accountId}`}>{x.accountName}</Link> : 'Sans compte'} ›{' '}
        {x.name}
      </p>
      <header className="cr-pagehead">
        <div>
          <h1 className="cr-h1">{x.name}</h1>
          <p className="cr-sub">
            {x.accountId && <Link to={`/accounts/${x.accountId}`}>{x.accountName}</Link>}{' '}
            <Badge tone="info">{x.stageName}</Badge>{' '}
            <Badge tone={x.status === 'won' ? 'success' : x.status === 'lost' ? 'danger' : 'neutral'}>
              {x.status === 'open' ? 'Ouverte' : x.status === 'won' ? 'Gagnée' : 'Perdue'}
            </Badge>
          </p>
        </div>
        {x.canEdit && x.status === 'open' && (
          <div className="cr-actions">
            {contact?.email && cfg.apps.mail && (
              <a
                className="tk-btn"
                href={`${cfg.apps.mail}/compose?to=${encodeURIComponent(contact.email)}&subject=${encodeURIComponent(x.name)}`}
              >
                Écrire
              </a>
            )}
            <button type="button" className="tk-btn" onClick={() => setClosing('lost')}>
              Marquer perdue
            </button>
            <button type="button" className="tk-btn tk-btn--primary" onClick={() => setClosing('won')}>
              Marquer gagnée
            </button>
          </div>
        )}
      </header>
      {x.warnings?.length ? (
        <div className="cr-banner" role="alert">
          Le gain est enregistré, mais : {x.warnings.join(', ')}. Les boutons restent disponibles.
        </div>
      ) : null}
      <Card>
        <ol className="cr-track" aria-label="Étapes">
          {x.stages.map((s, i) => (
            <li
              key={s.stageId}
              data-state={s.state}
              aria-current={s.state === 'current' ? 'step' : undefined}
            >
              <span className="dot">{s.state === 'done' ? '✓' : i + 1}</span>
              <span>
                <strong>{s.name}</strong>
                <small>
                  {s.probability} %
                  {s.enteredOn ? ` · ${s.enteredOn.slice(5).split('-').reverse().join('/')}` : ''}
                </small>
              </span>
            </li>
          ))}
        </ol>
      </Card>
      <div className="cr-cols">
        <div>
          <div className="cr-grid2" style={{ alignItems: 'start' }}>
            <Card
              title="Détails"
              id="details"
              aside={
                x.canEdit ? (
                  <button type="button" className="tk-btn" onClick={() => setEditing(true)}>
                    Modifier
                  </button>
                ) : undefined
              }
            >
              <div className="cr-grid2">
                <div>
                  <div className="cr-label">Montant</div>
                  <div className="cr-value">
                    <strong>{eur(x.amount, x.currency)} TTC</strong>
                  </div>
                  {x.amountExclTax != null && (
                    <div className="cr-label">{eur(x.amountExclTax, x.currency)} HT</div>
                  )}
                </div>
                <div>
                  <div className="cr-label">Probabilité</div>
                  <div className="cr-value">
                    <strong>{x.probability} %</strong>
                  </div>
                  <div className="cr-label">pondéré {eur(x.weighted)}</div>
                </div>
                <div>
                  <div className="cr-label">Clôture prévue</div>
                  <div className="cr-value">{dayLong(x.expectedCloseOn)}</div>
                </div>
                <div>
                  <div className="cr-label">Responsable</div>
                  <div className="cr-value">
                    <Avatar name={x.ownerName ?? x.ownerId} size={22} /> {x.ownerName}
                  </div>
                </div>
                <div>
                  <div className="cr-label">Produit</div>
                  <div className="cr-value">{x.product ?? '—'}</div>
                </div>
                <div>
                  <div className="cr-label">Source</div>
                  <div className="cr-value">{x.source ?? '—'}</div>
                </div>
              </div>
              {x.reason && (
                <p>
                  <Badge tone={x.status === 'won' ? 'success' : 'danger'}>
                    {x.status === 'won' ? 'Gagnée' : 'Perdue'}
                  </Badge>{' '}
                  Motif : {x.reason}
                  {x.reasonNote ? ` (${x.reasonNote})` : ''}
                </p>
              )}
            </Card>
            <FollowUpCard key={x.followUp?.dueOn ?? 'none'} o={x} />
          </div>
          <ContactsCard o={x} />
          <Timeline urn={x.urn} canNote={!!x.canEdit} />
        </div>
        <div>
          <QuoteCard o={x} />
          <TasksCard urn={x.urn} />
          {x.driveFolderUrn && drive && (
            <Card title="Documents" id="docs">
              <p className="cr-label">Les fichiers de l'opportunité sont dans son dossier Drive.</p>
              <a className="tk-btn" href={`${drive}/r/${x.driveFolderUrn}`}>
                Ouvrir le dossier dans Drive
              </a>
            </Card>
          )}
        </div>
      </div>
      {editing && <EditModal o={x} onClose={() => setEditing(false)} />}
      {closing && final(closing) && (
        <ReasonModal
          opp={x}
          stage={final(closing) as NonNullable<ReturnType<typeof final>>}
          onClose={() => setClosing(null)}
          onDone={() => setClosing(null)}
        />
      )}
    </>
  );
}
