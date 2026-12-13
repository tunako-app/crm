import { useState } from 'react';
import {
  type Account,
  apiBody,
  ErrorLine,
  Field,
  Modal,
  plusDays,
  useAct,
  useConfigCrm,
  useCrm,
  useGet,
} from '../lib';

interface Match {
  id: string;
  name: string;
  reason: string;
  detail?: string;
}

const REASON: Record<string, string> = {
  'same-siren': 'même SIREN',
  'same-vat': 'même TVA',
  'same-email': 'même adresse',
  'similar-name': 'nom proche',
};

/** The "2 comptes ressemblent à celui-ci" box: the candidates, with a way to go on anyway. */
function Duplicates({ matches }: { matches: Match[] }) {
  if (matches.length === 0) return null;
  return (
    <div className="cr-banner" role="alert">
      <div>
        <strong>
          {matches.length} {matches.length > 1 ? 'enregistrements ressemblent' : 'enregistrement ressemble'} à
          celui-ci
        </strong>
        <ul>
          {matches.map((m) => (
            <li key={m.id}>
              {m.name} ({REASON[m.reason] ?? m.reason}
              {m.detail ? `, ${m.detail}` : ''})
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function Foot({
  onClose,
  busy,
  label,
  danger,
}: {
  onClose: () => void;
  busy: boolean;
  label: string;
  danger?: boolean;
}) {
  return (
    <div className="cr-modal__foot">
      <button type="button" className="tk-btn" onClick={onClose}>
        Annuler
      </button>
      <button type="submit" className={`tk-btn ${danger ? '' : 'tk-btn--primary'}`} disabled={busy}>
        {label}
      </button>
    </div>
  );
}

export function NewAccount({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const crm = useCrm();
  const [f, setF] = useState({ name: '', siren: '', vatNumber: '', city: '', tags: '' });
  const [matches, setMatches] = useState<Match[]>([]);
  const create = useAct<Account, boolean>('POST', '/api/accounts', (ack) => ({
    name: f.name,
    ...(f.siren ? { siren: f.siren } : {}),
    ...(f.vatNumber ? { vatNumber: f.vatNumber } : {}),
    ...(f.city ? { address: { city: f.city } } : {}),
    tags: f.tags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
    ackDuplicates: ack,
  }));
  const submit = async (ack: boolean) => {
    try {
      onDone((await create.mutateAsync(ack)).id);
    } catch (err) {
      const b = apiBody(err);
      if (b?.code === 'duplicates') setMatches(b.matches);
    }
  };
  const look = async () => {
    if (f.name.trim().length < 3) return;
    setMatches(
      await crm
        .send<Match[]>('POST', '/api/duplicates/check', {
          object: 'account',
          name: f.name,
          siren: f.siren || undefined,
        })
        .catch(() => []),
    );
  };
  return (
    <Modal title="Nouveau compte" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit(matches.length > 0);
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
              onBlur={look}
            />
          )}
        </Field>
        <div className="cr-grid2">
          <Field label="SIREN" hint="9 chiffres">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                inputMode="numeric"
                value={f.siren}
                onChange={(e) => setF({ ...f, siren: e.target.value })}
                onBlur={look}
              />
            )}
          </Field>
          <Field label="N° de TVA">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.vatNumber}
                onChange={(e) => setF({ ...f, vatNumber: e.target.value })}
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
          <Field label="Étiquettes" hint="Séparées par des virgules">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.tags}
                onChange={(e) => setF({ ...f, tags: e.target.value })}
              />
            )}
          </Field>
        </div>
        <Duplicates matches={matches} />
        <ErrorLine
          error={create.error && apiBody(create.error)?.code !== 'duplicates' ? create.error : null}
        />
        <Foot
          onClose={onClose}
          busy={create.isPending}
          label={matches.length > 0 ? 'Créer malgré tout' : 'Créer le compte'}
          danger={matches.length > 0}
        />
      </form>
    </Modal>
  );
}

export function NewContact({
  onClose,
  onDone,
  accountId,
}: {
  onClose: () => void;
  onDone: (id: string) => void;
  accountId?: string;
}) {
  const accounts = useGet<{ items: Account[] }>('/api/accounts?limit=100');
  const [f, setF] = useState({
    firstName: '',
    lastName: '',
    jobTitle: '',
    email: '',
    phone: '',
    role: '',
    accountId: accountId ?? '',
  });
  const [matches, setMatches] = useState<Match[]>([]);
  const create = useAct<{ id: string }, boolean>('POST', '/api/contacts', (ack) => ({
    firstName: f.firstName || undefined,
    lastName: f.lastName,
    jobTitle: f.jobTitle || undefined,
    role: f.role || undefined,
    accountId: f.accountId || undefined,
    emails: f.email ? [{ address: f.email }] : [],
    phones: f.phone ? [{ number: f.phone }] : [],
    ackDuplicates: ack,
  }));
  const submit = async (ack: boolean) => {
    try {
      onDone((await create.mutateAsync(ack)).id);
    } catch (err) {
      const b = apiBody(err);
      if (b?.code === 'duplicates') setMatches(b.matches);
    }
  };
  return (
    <Modal title="Nouveau contact" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit(matches.length > 0);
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
              <select id={id} value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>
                <option value="">Non précisé</option>
                <option value="decision_maker">Décideur</option>
                <option value="prescriber">Prescripteur</option>
                <option value="user">Utilisateur</option>
                <option value="other">Autre</option>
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
                type="tel"
                value={f.phone}
                onChange={(e) => setF({ ...f, phone: e.target.value })}
              />
            )}
          </Field>
        </div>
        <Field label="Compte">
          {(id) => (
            <select id={id} value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}>
              <option value="">Aucun compte</option>
              {accounts.data?.items.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Duplicates matches={matches} />
        <ErrorLine
          error={create.error && apiBody(create.error)?.code !== 'duplicates' ? create.error : null}
        />
        <Foot
          onClose={onClose}
          busy={create.isPending}
          label={matches.length > 0 ? 'Créer malgré tout' : 'Créer le contact'}
          danger={matches.length > 0}
        />
      </form>
    </Modal>
  );
}

export function NewOpportunity({
  onClose,
  onDone,
  accountId,
}: {
  onClose: () => void;
  onDone: (id: string) => void;
  accountId?: string;
}) {
  const config = useConfigCrm();
  const accounts = useGet<{ items: Account[] }>('/api/accounts?limit=100');
  const [f, setF] = useState({
    name: '',
    accountId: accountId ?? '',
    amount: '',
    close: plusDays(30),
    pipelineId: '',
    followDate: plusDays(2),
    action: 'call',
  });
  const pipelines = config.data?.pipelines ?? [];
  const create = useAct<{ id: string }>('POST', '/api/opportunities', () => ({
    name: f.name,
    accountId: f.accountId || undefined,
    pipelineId: f.pipelineId || pipelines[0]?.id,
    amount: Number(f.amount.replace(',', '.')),
    expectedCloseOn: f.close,
    followUp: { dueOn: f.followDate, action: f.action },
  }));
  return (
    <Modal title="Nouvelle opportunité" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            onDone((await create.mutateAsync(undefined)).id);
          } catch {
            /* shown below */
          }
        }}
      >
        <Field label="Nom de l'opportunité" required>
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
        <Field label="Compte">
          {(id) => (
            <select id={id} value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}>
              <option value="">Aucun compte</option>
              {accounts.data?.items.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <div className="cr-grid2">
          <Field label="Montant TTC (€)" required>
            {(id) => (
              <input
                id={id}
                className="tk-input"
                required
                inputMode="decimal"
                value={f.amount}
                onChange={(e) => setF({ ...f, amount: e.target.value })}
              />
            )}
          </Field>
          <Field label="Clôture prévue" required>
            {(id) => (
              <input
                id={id}
                className="tk-input"
                type="date"
                required
                value={f.close}
                onChange={(e) => setF({ ...f, close: e.target.value })}
              />
            )}
          </Field>
          {pipelines.length > 1 && (
            <Field label="Pipeline">
              {(id) => (
                <select
                  id={id}
                  value={f.pipelineId}
                  onChange={(e) => setF({ ...f, pipelineId: e.target.value })}
                >
                  {pipelines.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
          <Field label="Prochaine relance" required>
            {(id) => (
              <input
                id={id}
                className="tk-input"
                type="date"
                required
                value={f.followDate}
                onChange={(e) => setF({ ...f, followDate: e.target.value })}
              />
            )}
          </Field>
          <Field label="Action prévue">
            {(id) => (
              <select id={id} value={f.action} onChange={(e) => setF({ ...f, action: e.target.value })}>
                <option value="call">Appeler</option>
                <option value="mail">Écrire</option>
                <option value="meeting">Rendez-vous</option>
                <option value="other">Autre</option>
              </select>
            )}
          </Field>
        </div>
        <ErrorLine error={create.error} />
        <Foot onClose={onClose} busy={create.isPending} label="Créer l'opportunité" />
      </form>
    </Modal>
  );
}

export function NewLead({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: '', company: '', email: '', phone: '', message: '' });
  const create = useAct('POST', '/api/leads', () => ({
    source: 'manual',
    name: f.name || undefined,
    company: f.company || undefined,
    email: f.email || undefined,
    phone: f.phone || undefined,
    message: f.message || undefined,
  }));
  return (
    <Modal title="Nouveau lead" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await create.mutateAsync(undefined);
            onDone();
          } catch {
            /* shown below */
          }
        }}
      >
        <div className="cr-grid2">
          <Field label="Nom">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.name}
                onChange={(e) => setF({ ...f, name: e.target.value })}
              />
            )}
          </Field>
          <Field label="Société">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.company}
                onChange={(e) => setF({ ...f, company: e.target.value })}
              />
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
                type="tel"
                value={f.phone}
                onChange={(e) => setF({ ...f, phone: e.target.value })}
              />
            )}
          </Field>
        </div>
        <Field label="Ce que le prospect a dit">
          {(id) => (
            <textarea
              id={id}
              rows={3}
              value={f.message}
              onChange={(e) => setF({ ...f, message: e.target.value })}
            />
          )}
        </Field>
        <ErrorLine error={create.error} />
        <Foot onClose={onClose} busy={create.isPending} label="Créer le lead" />
      </form>
    </Modal>
  );
}
