import { useState } from 'react';
import { useNavigate } from 'react-router';
import {
  type Account,
  apiBody,
  Badge,
  Card,
  Empty,
  ErrorLine,
  Field,
  type Lead,
  Modal,
  PageHead,
  useAct,
  useGet,
  when,
} from '../lib';
import { NewLead } from './forms';

const SOURCE: Record<string, string> = {
  form: 'Site web',
  mail: 'Mail',
  booking: 'Réservation',
  manual: 'Saisie',
};

interface Match {
  id: string;
  name: string;
  reason: string;
}

function Qualify({ lead, onClose }: { lead: Lead; onClose: () => void }) {
  const nav = useNavigate();
  const accounts = useGet<{ items: Account[] }>('/api/accounts?limit=100');
  const [accountId, setAccountId] = useState('');
  const [name, setName] = useState(lead.company ?? '');
  const [oppName, setOppName] = useState(
    lead.company ? `Affaire ${lead.company}` : `Affaire ${lead.name ?? ''}`,
  );
  const [amount, setAmount] = useState('');
  const [matches, setMatches] = useState<Match[]>([]);
  const qualify = useAct<{ account: { id: string } }, boolean>(
    'POST',
    `/api/leads/${lead.id}/qualify`,
    (ack) => ({
      account: accountId ? { accountId } : { name },
      createContact: true,
      opportunity: oppName ? { name: oppName, amount: Number(amount.replace(',', '.') || 0) } : null,
      ackDuplicates: ack,
    }),
  );
  const go = async (ack: boolean) => {
    try {
      const r = await qualify.mutateAsync(ack);
      nav(`/accounts/${r.account.id}`);
    } catch (err) {
      const b = apiBody(err);
      if (b?.code === 'duplicates') setMatches(b.matches);
    }
  };
  return (
    <Modal title="Qualifier le lead" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void go(false);
        }}
      >
        <p className="cr-sub">
          {lead.name ?? lead.email} · {SOURCE[lead.source]}
        </p>
        <Field label="Compte existant">
          {(id) => (
            <select id={id} value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Créer un nouveau compte</option>
              {accounts.data?.items.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        {!accountId && (
          <Field label="Nom du nouveau compte" required>
            {(id) => (
              <input
                id={id}
                className="tk-input"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            )}
          </Field>
        )}
        <div className="cr-grid2">
          <Field label="Opportunité">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={oppName}
                onChange={(e) => setOppName(e.target.value)}
              />
            )}
          </Field>
          <Field label="Montant TTC (€)">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            )}
          </Field>
        </div>
        {matches.length > 0 && (
          <div className="cr-banner" role="alert">
            <div>
              <strong>Ces comptes ressemblent à celui-ci</strong>
              <ul>
                {matches.map((m) => (
                  <li key={m.id}>
                    {m.name}{' '}
                    <button
                      type="button"
                      className="tk-btn tk-btn--small"
                      onClick={() => {
                        setAccountId(m.id);
                        setMatches([]);
                      }}
                    >
                      Utiliser ce compte
                    </button>
                  </li>
                ))}
              </ul>
            </div>
            <button type="button" className="tk-btn" onClick={() => void go(true)}>
              Créer malgré tout
            </button>
          </div>
        )}
        <ErrorLine error={apiBody(qualify.error)?.code === 'duplicates' ? null : qualify.error} />
        <div className="cr-modal__foot">
          <button type="button" className="tk-btn" onClick={onClose}>
            Annuler
          </button>
          <button type="submit" className="tk-btn tk-btn--primary" disabled={qualify.isPending}>
            Convertir en compte, contact et opportunité
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function Leads() {
  const [source, setSource] = useState('');
  const [making, setMaking] = useState(false);
  const [qualifying, setQualifying] = useState<Lead | null>(null);
  const list = useGet<{ items: Lead[]; counts: Record<string, number> }>(
    `/api/leads?limit=100${source ? `&source=${source}` : ''}`,
  );
  const dismiss = useAct<unknown, { id: string; reason?: string }>(
    'POST',
    (v) => `/api/leads/${v.id}/dismiss`,
    (v) => ({ reason: v.reason }),
  );
  return (
    <>
      <PageHead
        title="Leads"
        sub="Les prospects à qualifier : convertissez-les en compte, contact et opportunité, ou écartez-les."
        actions={
          <button type="button" className="tk-btn tk-btn--primary" onClick={() => setMaking(true)}>
            + Nouveau lead
          </button>
        }
      />
      <div className="cr-chips" role="group" aria-label="Source">
        {[
          ['', 'Tous', 'all'],
          ['form', 'Site web', 'form'],
          ['mail', 'Mail', 'mail'],
          ['booking', 'Réservations', 'booking'],
          ['manual', 'Saisie', 'manual'],
        ].map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            className="cr-chip"
            aria-pressed={source === key}
            onClick={() => setSource(key)}
          >
            {label} {list.data?.counts[count] ?? 0}
          </button>
        ))}
      </div>
      <Card>
        {!list.data ? (
          <Empty>Chargement…</Empty>
        ) : list.data.items.length === 0 ? (
          <Empty>Aucun lead à qualifier.</Empty>
        ) : (
          <ul className="cr-rows">
            {list.data.items.map((l) => (
              <li key={l.id}>
                <div className="grow">
                  <strong>{l.name ?? l.email}</strong>{' '}
                  <Badge tone="info">{l.sourceLabel ?? SOURCE[l.source]}</Badge>
                  <div className="cr-label">
                    {[l.company, l.email, l.phone].filter(Boolean).join(' · ')} · reçu {when(l.receivedAt)}
                    {l.appointmentAt ? ` · rendez-vous ${when(l.appointmentAt)}` : ''}
                  </div>
                  {l.message && <div>{l.message}</div>}
                </div>
                <button type="button" className="tk-btn tk-btn--primary" onClick={() => setQualifying(l)}>
                  Qualifier
                </button>
                <button
                  type="button"
                  className="tk-btn"
                  onClick={() => {
                    const reason = window.prompt('Pourquoi écarter ce lead ? (facultatif)') ?? undefined;
                    dismiss.mutate({ id: l.id, reason });
                  }}
                >
                  Écarter
                </button>
              </li>
            ))}
          </ul>
        )}
        <ErrorLine error={dismiss.error} />
      </Card>
      {making && <NewLead onClose={() => setMaking(false)} onDone={() => setMaking(false)} />}
      {qualifying && <Qualify lead={qualifying} onClose={() => setQualifying(null)} />}
    </>
  );
}
