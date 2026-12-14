import { useConfig } from '@tunako/react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import {
  Avatar,
  Badge,
  Card,
  type Contact,
  dayFull,
  Empty,
  ErrorLine,
  Field,
  Modal,
  PageHead,
  ROLE_LABEL,
  useAct,
  useConfigCrm,
  useCrm,
  useGet,
} from '../lib';
import { NewContact } from './forms';
import { Timeline } from './opportunity';

export function Contacts() {
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [role, setRole] = useState('');
  const [making, setMaking] = useState(false);
  const list = useGet<{ items: Contact[] }>(
    `/api/contacts?limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}${role ? `&role=${role}` : ''}`,
  );
  return (
    <>
      <PageHead
        title="Contacts"
        sub="Les interlocuteurs de vos comptes"
        actions={
          <>
            <Link className="tk-btn" to="/accounts">
              Comptes
            </Link>
            <button type="button" className="tk-btn tk-btn--primary" onClick={() => setMaking(true)}>
              + Nouveau contact
            </button>
          </>
        }
      />
      <Card>
        <div className="cr-filters">
          <Field label="Rechercher">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                type="search"
                placeholder="Nom, e-mail, téléphone ou compte"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            )}
          </Field>
          <Field label="Rôle">
            {(id) => (
              <select id={id} value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="">Tous</option>
                {Object.entries(ROLE_LABEL).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        {!list.data ? (
          <Empty>Chargement…</Empty>
        ) : list.data.items.length === 0 ? (
          <Empty>Aucun contact ne correspond.</Empty>
        ) : (
          <table className="cr-table">
            <caption className="tk-sr-only">Contacts</caption>
            <thead>
              <tr>
                <th scope="col">Contact</th>
                <th scope="col">Compte</th>
                <th scope="col">Adresse e-mail</th>
                <th scope="col">Téléphone</th>
                <th scope="col">Responsable</th>
              </tr>
            </thead>
            <tbody>
              {list.data.items.map((c) => (
                <tr key={c.id}>
                  <td>
                    <Link to={`/contacts/${c.id}`}>
                      <strong>{c.name}</strong>
                    </Link>{' '}
                    {c.role && <Badge tone="success">{ROLE_LABEL[c.role]}</Badge>}
                    <div className="cr-label">{c.jobTitle}</div>
                  </td>
                  <td>{c.accountId ? <Link to={`/accounts/${c.accountId}`}>{c.accountName}</Link> : '—'}</td>
                  <td>{c.emails[0]?.address ?? '—'}</td>
                  <td>{c.phones[0]?.number ?? '—'}</td>
                  <td>{c.ownerName}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {making && <NewContact onClose={() => setMaking(false)} onDone={(id) => nav(`/contacts/${id}`)} />}
    </>
  );
}

function EditContact({ c, onClose }: { c: Contact; onClose: () => void }) {
  const [f, setF] = useState({
    firstName: c.firstName ?? '',
    lastName: c.lastName,
    jobTitle: c.jobTitle ?? '',
    email: c.emails[0]?.address ?? '',
    phone: c.phones[0]?.number ?? '',
    role: c.role ?? '',
  });
  const save = useAct('PATCH', `/api/contacts/${c.id}`, () => ({
    firstName: f.firstName || null,
    lastName: f.lastName,
    jobTitle: f.jobTitle || null,
    ...(f.role ? { role: f.role } : {}),
    emails: f.email ? [{ address: f.email }] : [],
    phones: f.phone ? [{ number: f.phone }] : [],
    ackDuplicates: true,
  }));
  return (
    <Modal title="Modifier le contact" onClose={onClose}>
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
        <div className="cr-grid2">
          <Field label="Prénom">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.firstName}
                onChange={(e) => setF({ ...f, firstName: e.target.value })}
              />
            )}
          </Field>
          <Field label="Nom" required>
            {(id) => (
              <input
                id={id}
                className="tk-input"
                required
                value={f.lastName}
                onChange={(e) => setF({ ...f, lastName: e.target.value })}
              />
            )}
          </Field>
          <Field label="Poste">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.jobTitle}
                onChange={(e) => setF({ ...f, jobTitle: e.target.value })}
              />
            )}
          </Field>
          <Field label="Rôle">
            {(id) => (
              <select
                id={id}
                value={f.role}
                onChange={(e) => setF({ ...f, role: e.target.value as typeof f.role })}
              >
                <option value="">Non précisé</option>
                {Object.entries(ROLE_LABEL).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Adresse e-mail">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                type="email"
                value={f.email}
                onChange={(e) => setF({ ...f, email: e.target.value })}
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

export function ContactPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const crm = useCrm();
  const cfg = useConfig();
  const config = useConfigCrm();
  const c = useGet<Contact>(`/api/contacts/${id}`);
  const [editing, setEditing] = useState(false);
  if (c.isLoading) return <Empty>Chargement…</Empty>;
  if (!c.data) return <Empty>Ce contact n'est pas accessible.</Empty>;
  const x = c.data;
  const manager = config.data?.role === 'manager' || config.data?.role === 'admin';
  return (
    <>
      <p className="cr-crumbs">
        <Link to="/contacts">Contacts</Link> › {x.name}
      </p>
      <header className="cr-pagehead">
        <div>
          <h1 className="cr-h1">{x.name}</h1>
          <p className="cr-sub">
            {x.role && <Badge tone="success">{ROLE_LABEL[x.role]}</Badge>}{' '}
            {[x.jobTitle, x.accountName].filter(Boolean).join(' · ')}
          </p>
        </div>
        <div className="cr-actions">
          {x.emails[0] && cfg.apps.mail && (
            <a
              className="tk-btn tk-btn--primary"
              href={`${cfg.apps.mail}/compose?to=${encodeURIComponent(x.emails[0].address)}`}
            >
              Écrire
            </a>
          )}
          {x.canEdit && (
            <button type="button" className="tk-btn" onClick={() => setEditing(true)}>
              Modifier
            </button>
          )}
          {manager && (
            <button
              type="button"
              className="tk-btn"
              onClick={async () => {
                const d = await crm.send('GET', `/api/contacts/${x.id}/export`);
                const url = URL.createObjectURL(
                  new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' }),
                );
                const a = document.createElement('a');
                a.href = url;
                a.download = `${x.name}.json`;
                a.click();
                URL.revokeObjectURL(url);
              }}
            >
              Exporter ses données
            </button>
          )}
          {manager && (
            <button
              type="button"
              className="tk-btn"
              onClick={async () => {
                if (window.confirm(`Supprimer ${x.name} ?`)) {
                  await crm.send('DELETE', `/api/contacts/${x.id}`);
                  nav('/contacts');
                }
              }}
            >
              Supprimer
            </button>
          )}
        </div>
      </header>
      <div className="cr-cols">
        <div>
          <Card title="Coordonnées" id="coords">
            <div className="cr-grid2">
              <div>
                <div className="cr-label">Adresses e-mail</div>
                {x.emails.map((e) => (
                  <div key={e.address} className="cr-value">
                    {e.address}
                  </div>
                ))}
                {x.emails.length === 0 && <div className="cr-value">—</div>}
              </div>
              <div>
                <div className="cr-label">Téléphones</div>
                {x.phones.map((p) => (
                  <div key={p.number} className="cr-value">
                    <a href={`tel:${p.number}`}>{p.number}</a>
                  </div>
                ))}
                {x.phones.length === 0 && <div className="cr-value">—</div>}
              </div>
              <div>
                <div className="cr-label">Compte</div>
                <div className="cr-value">
                  {x.accountId ? <Link to={`/accounts/${x.accountId}`}>{x.accountName}</Link> : '—'}
                </div>
              </div>
              <div>
                <div className="cr-label">Responsable</div>
                <div className="cr-value">
                  <Avatar name={x.ownerName ?? x.ownerId} size={22} /> {x.ownerName}
                </div>
              </div>
            </div>
            {x.mailBookSynced && <p className="cr-hint">Ce contact est dans le carnet partagé de Mail.</p>}
            {x.accountUnpaid && (
              <Badge tone="danger">Le compte a un impayé de {x.accountUnpaid.days} jours</Badge>
            )}
          </Card>
          <Timeline urn={x.urn} canNote={!!x.canEdit} />
        </div>
        <div>
          <Card title="Consentement" id="consent">
            <p className="cr-label">
              La base légale et le consentement par contact arrivent dans une prochaine version.
            </p>
            <p className="cr-label">
              {x.openOpportunityCount ?? 0} opportunité(s) ouverte(s).{' '}
              {x.lastActivityAt ? `Dernière activité le ${dayFull(x.lastActivityAt as string)}.` : ''}
            </p>
          </Card>
        </div>
      </div>
      {editing && <EditContact c={x} onClose={() => setEditing(false)} />}
    </>
  );
}
