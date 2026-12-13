import { useConfig } from '@tunako/react';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import {
  type Account,
  Avatar,
  apiCode,
  Badge,
  Card,
  type Contact,
  dayFull,
  Empty,
  ErrorLine,
  eur,
  Field,
  Modal,
  type Opportunity,
  PageHead,
  ROLE_LABEL,
  useAct,
  useConfigCrm,
  useCrm,
  useGet,
} from '../lib';
import { NewAccount, NewContact, NewOpportunity } from './forms';
import { Timeline } from './opportunity';

const SEGMENTS: Array<[string, string, string]> = [
  ['all', 'Tous les comptes', 'all'],
  ['mine', 'Mes comptes', 'mine'],
  ['active-clients', 'Clients actifs', 'activeClients'],
  ['unpaid', 'Impayés', 'unpaid'],
  ['inactive-90', 'Sans activité depuis 90 jours', 'inactive90'],
];

export function Accounts() {
  const crm = useCrm();
  const config = useConfigCrm();
  const [segment, setSegment] = useState('all');
  const [q, setQ] = useState('');
  const [tag, setTag] = useState('');
  const [viewId, setViewId] = useState('');
  const [making, setMaking] = useState(false);
  const importId = useSearchParams()[0].get('importId');
  const query = `/api/accounts?limit=100&segment=${segment}${q ? `&q=${encodeURIComponent(q)}` : ''}${tag ? `&tag=${encodeURIComponent(tag)}` : ''}${viewId ? `&viewId=${viewId}` : ''}${importId ? `&importId=${importId}` : ''}`;
  const list = useGet<{ items: Account[]; counts: Record<string, number> }>(query);
  const views = useGet<Array<{ id: string; name: string; count: number }>>('/api/views?object=account');
  const tags = useGet<Array<{ tag: string; count: number }>>('/api/tags?object=account');
  const dismiss = useAct<unknown, { id: string; otherId: string }>(
    'POST',
    (v) => `/api/accounts/${v.id}/duplicate-dismissals`,
    (v) => ({ otherId: v.otherId }),
  );
  const manager = config.data?.role === 'manager' || config.data?.role === 'admin';
  return (
    <>
      <PageHead
        title="Comptes et contacts"
        sub="L'annuaire de vos clients"
        actions={
          <>
            <Link className="tk-btn" to="/contacts">
              Contacts
            </Link>
            {manager && (
              <button
                type="button"
                className="tk-btn"
                onClick={() => crm.download('/api/export/accounts', 'comptes.csv')}
              >
                Exporter en CSV
              </button>
            )}
            <button type="button" className="tk-btn tk-btn--primary" onClick={() => setMaking(true)}>
              + Nouveau compte
            </button>
          </>
        }
      />
      <div className="cr-side">
        <nav aria-label="Segments">
          <ul>
            {SEGMENTS.map(([key, label, count]) => (
              <li key={key}>
                <button
                  type="button"
                  aria-current={segment === key && !viewId}
                  onClick={() => {
                    setSegment(key);
                    setViewId('');
                  }}
                >
                  <span>{label}</span>
                  <span>{list.data?.counts[count] ?? ''}</span>
                </button>
              </li>
            ))}
          </ul>
          {views.data && views.data.length > 0 && <p className="cr-label">Vues enregistrées</p>}
          <ul>
            {views.data?.map((v) => (
              <li key={v.id}>
                <button type="button" aria-current={viewId === v.id} onClick={() => setViewId(v.id)}>
                  <span>{v.name}</span>
                  <span>{v.count}</span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <Card>
          <div className="cr-filters">
            <Field label="Rechercher">
              {(id) => (
                <input
                  id={id}
                  className="tk-input"
                  type="search"
                  placeholder="Nom, SIREN, ville ou contact"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
              )}
            </Field>
            <Field label="Étiquette">
              {(id) => (
                <select id={id} value={tag} onChange={(e) => setTag(e.target.value)}>
                  <option value="">Toutes</option>
                  {tags.data?.map((t) => (
                    <option key={t.tag} value={t.tag}>
                      {t.tag} ({t.count})
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          {!list.data ? (
            <Empty>Chargement…</Empty>
          ) : list.data.items.length === 0 ? (
            <Empty>Aucun compte ne correspond.</Empty>
          ) : (
            <table className="cr-table">
              <caption className="tk-sr-only">Comptes</caption>
              <thead>
                <tr>
                  <th scope="col">Compte</th>
                  <th scope="col">SIREN</th>
                  <th scope="col">Responsable</th>
                  <th scope="col" className="num">
                    Contacts
                  </th>
                  <th scope="col" className="num">
                    Opportunités ouvertes
                  </th>
                  <th scope="col">Dernière activité</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <Link to={`/accounts/${a.id}`}>
                        <strong>{a.name}</strong>
                      </Link>{' '}
                      {a.unpaid && <Badge tone="danger">Impayé depuis {a.unpaid.days} j</Badge>}
                      {a.tags.map((t) => (
                        <Badge key={t}>{t}</Badge>
                      ))}
                      <div className="cr-label">{a.city}</div>
                      {a.duplicateHint && (
                        <div className="cr-label">
                          <Badge tone="warning">Doublon possible</Badge> avec{' '}
                          <Link to={`/accounts/${a.duplicateHint.otherId}`}>{a.duplicateHint.otherName}</Link>{' '}
                          <button
                            type="button"
                            className="tk-btn tk-btn--small"
                            onClick={() =>
                              dismiss.mutate({
                                id: a.id,
                                otherId: (a.duplicateHint as { otherId: string }).otherId,
                              })
                            }
                          >
                            Ignorer
                          </button>
                        </div>
                      )}
                    </td>
                    <td>{a.siren ?? '—'}</td>
                    <td>
                      <Avatar name={a.ownerName ?? a.ownerId} size={22} /> {a.ownerName}
                    </td>
                    <td className="num">{a.contactCount}</td>
                    <td className="num">{a.openOpportunityCount}</td>
                    <td>{a.lastActivityAt ? dayFull(a.lastActivityAt) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
      {making && <NewAccount onClose={() => setMaking(false)} onDone={() => setMaking(false)} />}
    </>
  );
}

// ---- one account ----

interface Billing {
  connected: boolean;
  error?: string | null;
  invoiced?: number;
  collected?: number;
  balanceDue?: number;
  currency?: string;
  quotesBlocked?: boolean;
  unpaid?: { days: number; amount: number; invoiceNumber?: string; url?: string } | null;
  quotes?: Array<{
    number: string;
    title?: string;
    status: string;
    total: number;
    currency: string;
    date?: string;
    url?: string;
  }>;
  invoices?: Array<{
    number: string;
    status: string;
    total: number;
    currency: string;
    dueOn?: string | null;
    daysLate?: number | null;
    url?: string;
  }>;
  customerUrl?: string | null;
}

const INV_TONE: Record<string, 'neutral' | 'info' | 'success' | 'warning' | 'danger'> = {
  draft: 'neutral',
  issued: 'info',
  paid: 'success',
  overdue: 'danger',
  disputed: 'danger',
  sent: 'info',
  signed: 'success',
  refused: 'danger',
  expired: 'warning',
};
const INV_LABEL: Record<string, string> = {
  draft: 'Brouillon',
  issued: 'Émise',
  paid: 'Payée',
  overdue: 'Impayée',
  disputed: 'Litige',
  sent: 'Envoyé',
  signed: 'Signé',
  refused: 'Refusé',
  expired: 'Expiré',
};

function BillingCard({ a }: { a: Account }) {
  const [refresh, setRefresh] = useState(0);
  const b = useGet<Billing>(`/api/accounts/${a.id}/billing${refresh ? '?refresh=true' : ''}`);
  const make = useAct('POST', `/api/accounts/${a.id}/invoicerr-customer`, () => ({}));
  const d = b.data;
  if (!d?.connected)
    return (
      <Card title="Invoicerr" id="billing">
        <Empty>
          {d?.error
            ? "Invoicerr n'a pas répondu : le reste de la fiche fonctionne."
            : "Invoicerr n'est pas relié."}
        </Empty>
      </Card>
    );
  return (
    <Card
      title="Invoicerr"
      id="billing"
      aside={
        <button type="button" className="tk-btn tk-btn--small" onClick={() => setRefresh((n) => n + 1)}>
          Rafraîchir
        </button>
      }
    >
      {!a.invoicerrCustomerRef ? (
        <>
          <p className="cr-label">Ce compte n'a pas encore de client dans Invoicerr.</p>
          <button
            type="button"
            className="tk-btn tk-btn--primary"
            onClick={() => make.mutate(undefined)}
            disabled={make.isPending}
          >
            Créer le client dans Invoicerr
          </button>
          <ErrorLine error={make.error} />
        </>
      ) : (
        <>
          <div className="cr-kpis" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
            <div className="cr-kpi">
              <span>Facturé</span>
              <strong>{eur(d.invoiced ?? 0)}</strong>
            </div>
            <div className="cr-kpi">
              <span>Encaissé</span>
              <strong>{eur(d.collected ?? 0)}</strong>
            </div>
            <div className="cr-kpi">
              <span>Solde dû</span>
              <strong>{eur(d.balanceDue ?? 0)}</strong>
            </div>
          </div>
          <h3 className="cr-label">DEVIS</h3>
          <ul className="cr-rows">
            {d.quotes?.map((q) => (
              <li key={q.number + (q.date ?? '')}>
                <div className="grow">
                  <strong>{q.number}</strong> {q.title}
                  <div className="cr-label">{eur(q.total, q.currency)} TTC</div>
                  <Badge tone={INV_TONE[q.status]}>{INV_LABEL[q.status] ?? q.status}</Badge>
                </div>
                {q.url && (
                  <a className="tk-btn tk-btn--small" href={q.url}>
                    Ouvrir
                  </a>
                )}
              </li>
            ))}
          </ul>
          <h3 className="cr-label">FACTURES</h3>
          <ul className="cr-rows">
            {d.invoices?.map((i) => (
              <li key={i.number}>
                <div className="grow">
                  <strong>{i.number}</strong>
                  <div className="cr-label">
                    {eur(i.total, i.currency)} TTC{i.dueOn ? ` · échue le ${dayFull(i.dueOn)}` : ''}
                  </div>
                  <Badge tone={INV_TONE[i.status]}>
                    {i.status === 'overdue' && i.daysLate
                      ? `Impayée depuis ${i.daysLate} jours`
                      : (INV_LABEL[i.status] ?? i.status)}
                  </Badge>
                </div>
                {i.url && (
                  <a className="tk-btn tk-btn--small" href={i.url}>
                    Ouvrir
                  </a>
                )}
              </li>
            ))}
          </ul>
          {d.quotesBlocked && (
            <p className="tk-error">Création de devis bloquée : des factures sont impayées.</p>
          )}
        </>
      )}
    </Card>
  );
}

function EnrichModal({ a, onClose }: { a: Account; onClose: () => void }) {
  const [proposal, setProposal] = useState<{
    source: { name: string; url?: string };
    fields: Array<{ field: string; current: unknown; proposed: unknown }>;
  } | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const ask = useAct<NonNullable<typeof proposal>>('POST', `/api/accounts/${a.id}/enrichment`);
  const apply = useAct('POST', `/api/accounts/${a.id}/enrichment/apply`, () => ({ fields: picked }));
  const show = (v: unknown) =>
    v && typeof v === 'object' ? Object.values(v).filter(Boolean).join(', ') : String(v ?? '—');
  const LABEL: Record<string, string> = {
    name: 'Raison sociale',
    legalForm: 'Forme juridique',
    address: 'Adresse',
    sector: "Code d'activité",
    vatNumber: 'N° de TVA',
  };
  return (
    <Modal title="Enrichir depuis le registre" onClose={onClose} wide>
      {!proposal ? (
        <>
          <p>
            Le registre public sera interrogé pour le SIREN {a.siren}. Rien n'est écrit sans votre accord.
          </p>
          <ErrorLine error={error} />
          <div className="cr-modal__foot">
            <button type="button" className="tk-btn" onClick={onClose}>
              Annuler
            </button>
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              disabled={ask.isPending}
              onClick={async () => {
                setError(null);
                try {
                  const r = await ask.mutateAsync(undefined);
                  setProposal(r);
                  setPicked(r.fields.map((f) => f.field));
                } catch (e) {
                  setError(e);
                }
              }}
            >
              Interroger le registre
            </button>
          </div>
        </>
      ) : proposal.fields.length === 0 ? (
        <Empty>Le registre n'a rien de nouveau pour ce compte.</Empty>
      ) : (
        <>
          <p className="cr-label">Source : {proposal.source.name}. Cochez ce que vous acceptez.</p>
          <table className="cr-table">
            <thead>
              <tr>
                <th scope="col">Appliquer</th>
                <th scope="col">Champ</th>
                <th scope="col">Actuel</th>
                <th scope="col">Proposé</th>
              </tr>
            </thead>
            <tbody>
              {proposal.fields.map((f) => (
                <tr key={f.field}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Appliquer ${LABEL[f.field]}`}
                      checked={picked.includes(f.field)}
                      onChange={(e) =>
                        setPicked(
                          e.target.checked ? [...picked, f.field] : picked.filter((x) => x !== f.field),
                        )
                      }
                    />
                  </td>
                  <th scope="row">{LABEL[f.field] ?? f.field}</th>
                  <td>{show(f.current)}</td>
                  <td>{show(f.proposed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <ErrorLine error={apply.error} />
          <div className="cr-modal__foot">
            <button type="button" className="tk-btn" onClick={onClose}>
              Fermer
            </button>
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              disabled={picked.length === 0 || apply.isPending}
              onClick={async () => {
                try {
                  await apply.mutateAsync(undefined);
                  onClose();
                } catch {
                  /* shown above */
                }
              }}
            >
              Appliquer les champs cochés
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

function EditAccount({ a, onClose }: { a: Account; onClose: () => void }) {
  const [f, setF] = useState({
    name: a.name,
    siren: a.siren ?? '',
    vat: a.vatNumber ?? '',
    sector: a.sector ?? '',
    phone: a.phone ?? '',
    line1: a.address?.line1 ?? '',
    postalCode: a.address?.postalCode ?? '',
    city: a.address?.city ?? '',
    billingEmail: a.billingEmail ?? '',
  });
  const save = useAct('PATCH', `/api/accounts/${a.id}`, (ack: boolean) => ({
    name: f.name,
    siren: f.siren || null,
    vatNumber: f.vat || null,
    sector: f.sector || null,
    phone: f.phone || null,
    billingEmail: f.billingEmail || null,
    address: { line1: f.line1, postalCode: f.postalCode, city: f.city },
    ackDuplicates: ack,
  }));
  const dup = apiCode(save.error) === 'duplicates';
  return (
    <Modal title="Modifier le compte" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await save.mutateAsync(dup);
            onClose();
          } catch {
            /* shown below */
          }
        }}
      >
        <Field label="Raison sociale" required>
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
          <Field label="SIREN">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.siren}
                onChange={(e) => setF({ ...f, siren: e.target.value })}
              />
            )}
          </Field>
          <Field label="N° de TVA">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.vat}
                onChange={(e) => setF({ ...f, vat: e.target.value })}
              />
            )}
          </Field>
          <Field label="Secteur">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.sector}
                onChange={(e) => setF({ ...f, sector: e.target.value })}
              />
            )}
          </Field>
          <Field label="Téléphone">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.phone}
                onChange={(e) => setF({ ...f, phone: e.target.value })}
              />
            )}
          </Field>
          <Field label="Adresse">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.line1}
                onChange={(e) => setF({ ...f, line1: e.target.value })}
              />
            )}
          </Field>
          <Field label="Code postal">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.postalCode}
                onChange={(e) => setF({ ...f, postalCode: e.target.value })}
              />
            )}
          </Field>
          <Field label="Ville">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.city}
                onChange={(e) => setF({ ...f, city: e.target.value })}
              />
            )}
          </Field>
          <Field label="E-mail de facturation">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                type="email"
                value={f.billingEmail}
                onChange={(e) => setF({ ...f, billingEmail: e.target.value })}
              />
            )}
          </Field>
        </div>
        {dup ? (
          <p className="tk-error" role="alert">
            Un compte ressemble à celui-ci. Enregistrer à nouveau pour continuer.
          </p>
        ) : (
          <ErrorLine error={save.error} />
        )}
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

export function AccountPage() {
  const { id } = useParams();
  const cfg = useConfig();
  const config = useConfigCrm();
  const acc = useGet<Account>(`/api/accounts/${id}`);
  const contacts = useGet<{ items: Contact[] }>(`/api/contacts?accountId=${id}&limit=100`);
  const opps = useGet<{ items: Opportunity[]; totals: { count: number } }>(
    `/api/opportunities?accountId=${id}&status=all&limit=100`,
  );
  const [editing, setEditing] = useState(false);
  const [enrich, setEnrich] = useState(false);
  const [newOpp, setNewOpp] = useState(false);
  const [newContact, setNewContact] = useState(false);
  const [tag, setTag] = useState('');
  const patch = useAct('PATCH', `/api/accounts/${id}`, (tags: string[]) => ({ tags }));
  if (acc.isLoading) return <Empty>Chargement…</Empty>;
  if (!acc.data) return <Empty>Ce compte n'est pas accessible.</Empty>;
  const a = acc.data;
  const fields = (config.data?.customFields ?? []).filter((f) => f.object === 'account' && f.views.record);
  const mail = cfg.apps.mail;
  const email = contacts.data?.items.find((c) => c.emails[0])?.emails[0]?.address;
  const addr = (x?: { line1?: string; postalCode?: string; city?: string }) =>
    [x?.line1, [x?.postalCode, x?.city].filter(Boolean).join(' ')].filter(Boolean).join(', ') || '—';
  return (
    <>
      <p className="cr-crumbs">
        <Link to="/accounts">Comptes</Link> › {a.name}
      </p>
      <header className="cr-pagehead">
        <div>
          <h1 className="cr-h1">{a.name}</h1>
          <p className="cr-sub">
            {a.tags.includes('client') && <Badge tone="success">Client</Badge>}{' '}
            {a.unpaid && <Badge tone="danger">Impayé</Badge>} <Badge>Équipe {a.teamId}</Badge>{' '}
            {a.address?.city}
            {a.clientSince ? ` · client depuis ${dayFull(a.clientSince)}` : ''}
          </p>
        </div>
        <div className="cr-actions">
          {email && mail && (
            <a
              className="tk-btn tk-btn--primary"
              href={`${mail}/compose?to=${encodeURIComponent(email)}&subject=${encodeURIComponent(a.name)}`}
            >
              Écrire
            </a>
          )}
          {a.canEdit && (
            <button type="button" className="tk-btn" onClick={() => setNewOpp(true)}>
              + Nouvelle opportunité
            </button>
          )}
        </div>
      </header>
      {a.unpaid && (
        <div className="cr-banner" role="alert">
          <div>
            <strong>Impayé depuis {a.unpaid.days} jours</strong>
            Facture {a.unpaid.invoiceNumber} : {eur(a.unpaid.amount, a.unpaid.currency)} en retard. Les
            nouveaux devis sont bloqués tant que le litige n'est pas levé.
          </div>
          {a.unpaid.url && (
            <a className="tk-btn" href={a.unpaid.url}>
              Voir la facture dans Invoicerr
            </a>
          )}
        </div>
      )}
      <div className="cr-cols">
        <div>
          <Card
            title="Identité"
            id="identity"
            aside={
              a.canEdit ? (
                <>
                  {config.data?.connectors.companyRegister && (
                    <button
                      type="button"
                      className="tk-btn"
                      onClick={() => setEnrich(true)}
                      disabled={!a.siren}
                      title={a.siren ? undefined : "Le compte n'a pas de SIREN"}
                    >
                      Enrichir depuis le registre
                    </button>
                  )}
                  <button type="button" className="tk-btn" onClick={() => setEditing(true)}>
                    Modifier
                  </button>
                </>
              ) : undefined
            }
          >
            <div className="cr-grid2">
              <div>
                <div className="cr-label">SIREN</div>
                <div className="cr-value">{a.siren ?? '—'}</div>
              </div>
              <div>
                <div className="cr-label">N° de TVA</div>
                <div className="cr-value">{a.vatNumber ?? '—'}</div>
              </div>
              <div>
                <div className="cr-label">Adresse du siège</div>
                <div className="cr-value">{addr(a.address)}</div>
              </div>
              <div>
                <div className="cr-label">Adresse de facturation</div>
                <div className="cr-value">{addr(a.billingAddress)}</div>
              </div>
              <div>
                <div className="cr-label">Secteur</div>
                <div className="cr-value">{a.sector ?? '—'}</div>
              </div>
              <div>
                <div className="cr-label">Responsable du compte</div>
                <div className="cr-value">
                  <Avatar name={a.ownerName ?? a.ownerId} size={22} /> {a.ownerName}
                </div>
              </div>
            </div>
          </Card>
          {fields.length > 0 && (
            <Card title="Champs personnalisés" id="custom">
              <div className="cr-grid2">
                {fields.map((f) => (
                  <div key={f.id}>
                    <div className="cr-label">{f.label}</div>
                    <div className="cr-value">
                      {typeof a.customFields?.[f.key] === 'boolean'
                        ? a.customFields[f.key]
                          ? 'Oui'
                          : 'Non'
                        : (a.customFields?.[f.key] ?? '—')}
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          )}
          <Card title="Étiquettes" id="tags">
            <div className="cr-chips">
              {a.tags.map((t) => (
                <span key={t} className="cr-badge">
                  {t}
                  {a.canEdit && (
                    <button
                      type="button"
                      className="tk-btn tk-btn--ghost tk-btn--small"
                      aria-label={`Retirer l'étiquette ${t}`}
                      onClick={() => patch.mutate(a.tags.filter((x) => x !== t))}
                    >
                      ✕
                    </button>
                  )}
                </span>
              ))}
            </div>
            {a.canEdit && (
              <form
                className="cr-actions"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (tag.trim()) patch.mutate([...a.tags, tag.trim()], { onSuccess: () => setTag('') });
                }}
              >
                <input
                  className="tk-input"
                  aria-label="Nouvelle étiquette"
                  value={tag}
                  onChange={(e) => setTag(e.target.value)}
                />
                <button type="submit" className="tk-btn">
                  Ajouter une étiquette
                </button>
              </form>
            )}
          </Card>
          <Card title="Opportunités" id="opps" aside={`${opps.data?.totals.count ?? 0} au total`}>
            {opps.data && opps.data.items.length === 0 ? (
              <Empty>Aucune opportunité.</Empty>
            ) : (
              <table className="cr-table">
                <caption className="tk-sr-only">Opportunités du compte</caption>
                <thead>
                  <tr>
                    <th scope="col">Opportunité</th>
                    <th scope="col" className="num">
                      Montant
                    </th>
                    <th scope="col">Étape</th>
                    <th scope="col">Clôture</th>
                  </tr>
                </thead>
                <tbody>
                  {opps.data?.items.map((o) => (
                    <tr key={o.id}>
                      <td>
                        <Link to={`/opportunities/${o.id}`}>{o.name}</Link>
                      </td>
                      <td className="num">{eur(o.amount, o.currency)} TTC</td>
                      <td>
                        <Badge
                          tone={o.status === 'won' ? 'success' : o.status === 'lost' ? 'danger' : 'info'}
                        >
                          {o.stageName} {o.status === 'open' ? `${o.probability} %` : ''}
                        </Badge>
                      </td>
                      <td>{dayFull(o.expectedCloseOn)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
          <Timeline urn={a.urn} canNote={!!a.canEdit} />
        </div>
        <div>
          <BillingCard a={a} />
          <Card title="Contacts" id="contacts">
            <ul className="cr-rows">
              {contacts.data?.items.map((c) => (
                <li key={c.id}>
                  <Avatar name={c.name} />
                  <div className="grow">
                    <Link to={`/contacts/${c.id}`}>
                      <strong>{c.name}</strong>
                    </Link>
                    <div className="cr-label">
                      {[c.jobTitle, c.role ? ROLE_LABEL[c.role].toLowerCase() : null]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
            {a.canEdit && (
              <button type="button" className="tk-btn" onClick={() => setNewContact(true)}>
                + Ajouter un contact
              </button>
            )}
          </Card>
          {a.driveFolderUrn && cfg.apps.drive && (
            <Card title="Dossier Drive" id="drive">
              <p className="cr-label">Droits : l'équipe responsable.</p>
              <a className="tk-btn" href={`${cfg.apps.drive}/r/${a.driveFolderUrn}`}>
                Ouvrir dans Drive
              </a>
            </Card>
          )}
        </div>
      </div>
      {editing && <EditAccount a={a} onClose={() => setEditing(false)} />}
      {enrich && <EnrichModal a={a} onClose={() => setEnrich(false)} />}
      {newOpp && (
        <NewOpportunity accountId={a.id} onClose={() => setNewOpp(false)} onDone={() => setNewOpp(false)} />
      )}
      {newContact && (
        <NewContact
          accountId={a.id}
          onClose={() => setNewContact(false)}
          onDone={() => setNewContact(false)}
        />
      )}
    </>
  );
}
