import { useDirectory } from '@tunako/react';
import { useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router';
import {
  Badge,
  Card,
  type Config,
  type CustomField,
  Empty,
  ErrorLine,
  Field,
  PageHead,
  type Pipeline,
  type Reason,
  type Role,
  useAct,
  useConfigCrm,
  useCrm,
  useGet,
  when,
} from '../lib';

const SECTIONS: Array<[string, string]> = [
  ['pipelines', 'Pipelines et étapes'],
  ['reasons', 'Motifs de gain et de perte'],
  ['fields', 'Champs personnalisés'],
  ['teams', 'Équipes et rôles'],
  ['settings', 'Règles et alertes'],
  ['connectors', 'Connecteurs'],
  ['reassign', 'Réaffectation'],
  ['data', 'Import et export'],
  ['audit', 'Journal'],
];

const ROLES: Array<[Role, string]> = [
  ['admin', 'Administrateur'],
  ['manager', 'Responsable'],
  ['sales', 'Commercial'],
  ['reader', 'Lecteur'],
  ['none', 'Aucun accès'],
];

// ---- pipelines ----

interface StageDraft {
  id?: string;
  name: string;
  probability: number;
  kind: 'open' | 'won' | 'lost';
  taskTitle: string;
  taskDays: number;
  deposit: boolean;
}

function PipelineEditor({ p }: { p: Pipeline | null }) {
  const [name, setName] = useState(p?.name ?? '');
  const [stages, setStages] = useState<StageDraft[]>(
    p?.stages.map((s) => ({
      id: s.id,
      name: s.name,
      probability: s.probability,
      kind: s.kind,
      taskTitle: s.followUpTask?.title ?? '',
      taskDays: s.followUpTask?.dueInDays ?? 2,
      deposit: s.createDepositInvoice,
    })) ?? [
      { name: 'Qualification', probability: 10, kind: 'open', taskTitle: '', taskDays: 2, deposit: false },
    ],
  );
  const [moveTo, setMoveTo] = useState('');
  const body = () => ({
    name,
    stages: stages.map((s) => ({
      ...(s.id ? { id: s.id } : {}),
      name: s.name,
      kind: s.kind,
      probability: s.probability,
      followUpTask: s.taskTitle ? { title: s.taskTitle, dueInDays: s.taskDays } : null,
      createDepositInvoice: s.deposit,
    })),
  });
  const save = useAct('PUT', `/api/admin/pipelines/${p?.id}${moveTo ? `?moveTo=${moveTo}` : ''}`, body);
  const create = useAct('POST', '/api/admin/pipelines', body);
  const del = useAct('DELETE', `/api/admin/pipelines/${p?.id}`);
  const set = (i: number, patch: Partial<StageDraft>) =>
    setStages(stages.map((s, n) => (n === i ? { ...s, ...patch } : s)));
  const move = (i: number, d: number) => {
    const next = [...stages];
    const j = i + d;
    if (j < 0 || j >= next.length || next[i].kind !== 'open' || next[j].kind !== 'open') return;
    [next[i], next[j]] = [next[j], next[i]];
    setStages(next);
  };
  const error = (save.error ?? create.error ?? del.error) as { body?: { code?: string } } | null;
  return (
    <Card title={p ? p.name : 'Nouveau pipeline'} id={`pl-${p?.id ?? 'new'}`}>
      <Field label="Nom du pipeline">
        {(id) => (
          <input id={id} className="tk-input" value={name} onChange={(e) => setName(e.target.value)} />
        )}
      </Field>
      <table className="cr-table">
        <caption className="tk-sr-only">Étapes</caption>
        <thead>
          <tr>
            <th scope="col">Étape</th>
            <th scope="col">Probabilité (%)</th>
            <th scope="col">Tâche de suivi à l'entrée</th>
            <th scope="col">Délai (jours)</th>
            <th scope="col">Ordre</th>
          </tr>
        </thead>
        <tbody>
          {stages.map((s, i) => (
            <tr key={s.id ?? i}>
              <td>
                <input
                  className="tk-input"
                  aria-label="Nom de l'étape"
                  value={s.name}
                  onChange={(e) => set(i, { name: e.target.value })}
                />{' '}
                {s.kind !== 'open' && (
                  <Badge tone={s.kind === 'won' ? 'success' : 'danger'}>
                    {s.kind === 'won' ? 'Gagnée' : 'Perdue'}
                  </Badge>
                )}
              </td>
              <td>
                <input
                  className="tk-input"
                  aria-label={`Probabilité de ${s.name}`}
                  type="number"
                  min={0}
                  max={100}
                  disabled={s.kind !== 'open'}
                  value={s.probability}
                  onChange={(e) => set(i, { probability: Number(e.target.value) })}
                  style={{ width: 80 }}
                />
              </td>
              <td>
                {s.kind === 'open' ? (
                  <input
                    className="tk-input"
                    aria-label={`Tâche de ${s.name}`}
                    value={s.taskTitle}
                    onChange={(e) => set(i, { taskTitle: e.target.value })}
                  />
                ) : s.kind === 'won' ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={s.deposit}
                      onChange={(e) => set(i, { deposit: e.target.checked })}
                    />{' '}
                    Créer la facture d'acompte
                  </label>
                ) : null}
              </td>
              <td>
                {s.kind === 'open' && (
                  <input
                    className="tk-input"
                    aria-label={`Délai de ${s.name}`}
                    type="number"
                    min={0}
                    max={365}
                    value={s.taskDays}
                    onChange={(e) => set(i, { taskDays: Number(e.target.value) })}
                    style={{ width: 70 }}
                  />
                )}
              </td>
              <td>
                {s.kind === 'open' && (
                  <>
                    <button
                      type="button"
                      className="tk-btn tk-btn--small"
                      aria-label={`Monter ${s.name}`}
                      onClick={() => move(i, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="tk-btn tk-btn--small"
                      aria-label={`Descendre ${s.name}`}
                      onClick={() => move(i, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="tk-btn tk-btn--small"
                      aria-label={`Retirer ${s.name}`}
                      onClick={() => setStages(stages.filter((_, n) => n !== i))}
                    >
                      Retirer
                    </button>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="cr-actions">
        <button
          type="button"
          className="tk-btn"
          onClick={() =>
            setStages([
              ...stages.filter((s) => s.kind === 'open'),
              { name: '', probability: 50, kind: 'open', taskTitle: '', taskDays: 2, deposit: false },
              ...stages.filter((s) => s.kind !== 'open'),
            ])
          }
        >
          + Ajouter une étape
        </button>
        {p ? (
          <>
            <button type="button" className="tk-btn tk-btn--primary" onClick={() => save.mutate(undefined)}>
              Enregistrer
            </button>
            <button type="button" className="tk-btn" onClick={() => del.mutate(undefined)}>
              Supprimer le pipeline
            </button>
          </>
        ) : (
          <button type="button" className="tk-btn tk-btn--primary" onClick={() => create.mutate(undefined)}>
            Créer le pipeline
          </button>
        )}
      </div>
      {error?.body?.code === 'stage-in-use' && (
        <p className="tk-error" role="alert">
          Une étape retirée contient encore des opportunités. Choisissez où les déplacer, puis enregistrez à
          nouveau.{' '}
          <select aria-label="Déplacer vers" value={moveTo} onChange={(e) => setMoveTo(e.target.value)}>
            <option value="">Choisir…</option>
            {p?.stages
              .filter((s) => stages.some((x) => x.id === s.id))
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
          </select>
        </p>
      )}
      <ErrorLine
        error={error?.body?.code === 'stage-in-use' ? null : (save.error ?? create.error ?? del.error)}
      />
    </Card>
  );
}

function Pipelines({ config }: { config: Config }) {
  return (
    <>
      {config.pipelines.map((p) => (
        <PipelineEditor key={p.id + JSON.stringify(p.stages.map((s) => s.id + s.probability))} p={p} />
      ))}
      <PipelineEditor p={null} />
    </>
  );
}

// ---- reasons ----

function Reasons({ config }: { config: Config }) {
  const [win, setWin] = useState<Reason[]>(config.reasons.win.filter((r) => r.active !== false));
  const [loss, setLoss] = useState<Reason[]>(config.reasons.loss.filter((r) => r.active !== false));
  const [required, setRequired] = useState(config.reasons.required);
  const save = useAct('PUT', '/api/admin/reasons', () => ({
    win: win.map((r) => ({ id: r.id || undefined, name: r.name })),
    loss: loss.map((r) => ({ id: r.id || undefined, name: r.name })),
    required,
  }));
  const list = (title: string, items: Reason[], set: (r: Reason[]) => void) => (
    <Card title={title} id={`reasons-${title}`}>
      <ul className="cr-rows">
        {items.map((r, i) => (
          <li key={r.id || i}>
            <input
              className="tk-input grow"
              aria-label={`${title} ${i + 1}`}
              value={r.name}
              onChange={(e) => set(items.map((x, n) => (n === i ? { ...x, name: e.target.value } : x)))}
            />
            <button
              type="button"
              className="tk-btn tk-btn--small"
              onClick={() => set(items.filter((_, n) => n !== i))}
            >
              Retirer
            </button>
          </li>
        ))}
      </ul>
      <button type="button" className="tk-btn" onClick={() => set([...items, { id: '', name: '' }])}>
        + Ajouter un motif
      </button>
    </Card>
  );
  return (
    <>
      {list('Motifs de gain', win, setWin)}
      {list('Motifs de perte', loss, setLoss)}
      <label>
        <input type="checkbox" checked={required} onChange={(e) => setRequired(e.target.checked)} /> Un motif
        est obligatoire pour clore une opportunité
      </label>
      <p className="cr-hint">
        Un motif déjà utilisé est conservé (masqué pour les nouveaux choix) afin que les rapports le montrent
        encore.
      </p>
      <ErrorLine error={save.error} />
      <button type="button" className="tk-btn tk-btn--primary" onClick={() => save.mutate(undefined)}>
        Enregistrer les motifs
      </button>
    </>
  );
}

// ---- custom fields ----

function Fields({ config }: { config: Config }) {
  const [f, setF] = useState({ object: 'account', label: '', type: 'text', options: '', list: false });
  const create = useAct('POST', '/api/admin/custom-fields', () => ({
    object: f.object,
    label: f.label,
    type: f.type,
    options: f.options
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    views: { record: true, list: f.list, mobile: false },
  }));
  const patch = useAct<unknown, { id: string; views: CustomField['views'] }>(
    'PATCH',
    (v) => `/api/admin/custom-fields/${v.id}`,
    (v) => ({ views: v.views }),
  );
  const del = useAct<unknown, string>('DELETE', (id) => `/api/admin/custom-fields/${id}`);
  return (
    <>
      <Card
        title="Champs personnalisés"
        id="fields"
        aside="Aucune limite de nombre : vous choisissez où chacun s'affiche."
      >
        {config.customFields.length === 0 ? (
          <Empty>Aucun champ personnalisé.</Empty>
        ) : (
          <table className="cr-table">
            <caption className="tk-sr-only">Champs personnalisés</caption>
            <thead>
              <tr>
                <th scope="col">Champ</th>
                <th scope="col">Objet</th>
                <th scope="col">Type</th>
                <th scope="col">Fiche</th>
                <th scope="col">Liste</th>
                <th scope="col">Mobile</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {config.customFields.map((c) => (
                <tr key={c.id}>
                  <th scope="row">
                    {c.label} <small className="cr-label">({c.key})</small>
                  </th>
                  <td>{c.object}</td>
                  <td>{c.type}</td>
                  {(['record', 'list', 'mobile'] as const).map((k) => (
                    <td key={k}>
                      <input
                        type="checkbox"
                        aria-label={`${c.label} : ${k}`}
                        checked={c.views[k]}
                        onChange={(e) =>
                          patch.mutate({ id: c.id, views: { ...c.views, [k]: e.target.checked } })
                        }
                      />
                    </td>
                  ))}
                  <td>
                    <button
                      type="button"
                      className="tk-btn tk-btn--small"
                      onClick={() =>
                        window.confirm(`Supprimer ${c.label} et ses valeurs ?`) && del.mutate(c.id)
                      }
                    >
                      Supprimer
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Card title="Ajouter un champ" id="field-new">
        <div className="cr-grid2">
          <Field label="Objet">
            {(id) => (
              <select id={id} value={f.object} onChange={(e) => setF({ ...f, object: e.target.value })}>
                <option value="account">Compte</option>
                <option value="contact">Contact</option>
                <option value="opportunity">Opportunité</option>
                <option value="lead">Lead</option>
              </select>
            )}
          </Field>
          <Field label="Type">
            {(id) => (
              <select id={id} value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>
                <option value="text">Texte</option>
                <option value="number">Nombre</option>
                <option value="date">Date</option>
                <option value="list">Liste</option>
                <option value="checkbox">Case à cocher</option>
              </select>
            )}
          </Field>
          <Field label="Nom du champ" required>
            {(id) => (
              <input
                id={id}
                className="tk-input"
                value={f.label}
                onChange={(e) => setF({ ...f, label: e.target.value })}
              />
            )}
          </Field>
          {f.type === 'list' && (
            <Field label="Options" hint="Séparées par des virgules">
              {(id) => (
                <input
                  id={id}
                  className="tk-input"
                  value={f.options}
                  onChange={(e) => setF({ ...f, options: e.target.value })}
                />
              )}
            </Field>
          )}
        </div>
        <label>
          <input type="checkbox" checked={f.list} onChange={(e) => setF({ ...f, list: e.target.checked })} />{' '}
          Afficher aussi dans les listes
        </label>
        <ErrorLine error={create.error ?? patch.error ?? del.error} />
        <div className="cr-actions">
          <button
            type="button"
            className="tk-btn tk-btn--primary"
            disabled={!f.label}
            onClick={() =>
              create.mutate(undefined, { onSuccess: () => setF({ ...f, label: '', options: '' }) })
            }
          >
            Ajouter le champ
          </button>
        </div>
      </Card>
    </>
  );
}

// ---- teams ----

interface Team {
  id: string;
  name: string;
  role: Role;
  accountVisibility: 'team' | 'organization';
  members: Array<{ userId: string; name: string }>;
}

function Teams() {
  const teams = useGet<Team[]>('/api/admin/teams');
  const set = useAct<unknown, { id: string; role: Role; accountVisibility: string }>(
    'PUT',
    (v) => `/api/admin/teams/${v.id}`,
    (v) => ({ role: v.role, accountVisibility: v.accountVisibility }),
  );
  return (
    <Card
      title="Équipes et rôles"
      id="teams"
      aside="Les groupes viennent de Tunako ID. Le changement s'applique tout de suite à toutes les fiches de l'équipe."
    >
      {!teams.data ? (
        <Empty>Chargement…</Empty>
      ) : (
        <table className="cr-table">
          <caption className="tk-sr-only">Groupes</caption>
          <thead>
            <tr>
              <th scope="col">Groupe</th>
              <th scope="col">Membres</th>
              <th scope="col">Rôle dans le CRM</th>
              <th scope="col">Comptes visibles par</th>
            </tr>
          </thead>
          <tbody>
            {teams.data.map((t) => (
              <tr key={t.id}>
                <th scope="row">{t.name}</th>
                <td>{t.members.map((m) => m.name).join(', ')}</td>
                <td>
                  <select
                    aria-label={`Rôle de ${t.name}`}
                    value={t.role}
                    onChange={(e) =>
                      set.mutate({
                        id: t.id,
                        role: e.target.value as Role,
                        accountVisibility: t.accountVisibility,
                      })
                    }
                  >
                    {ROLES.map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <select
                    aria-label={`Visibilité des comptes de ${t.name}`}
                    value={t.accountVisibility}
                    onChange={(e) =>
                      set.mutate({ id: t.id, role: t.role, accountVisibility: e.target.value })
                    }
                  >
                    <option value="team">L'équipe seule</option>
                    <option value="organization">Toute l'organisation</option>
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ErrorLine error={set.error ?? teams.error} />
    </Card>
  );
}

// ---- settings ----

interface Settings {
  alerts: { announceWon: boolean; announceLost: boolean; channelUrn: string | null };
  requireFollowUp: boolean;
  invoicerr: {
    createCustomer: string;
    reconcile: boolean;
    unpaidBanner: { enabled: boolean; afterDays: number };
    blockQuotesWhenUnpaid: boolean;
    depositSharePercent: number;
  };
  inactiveReviewYears: number | null;
}

function SettingsForm() {
  const s = useGet<Settings>('/api/admin/settings');
  const [draft, setDraft] = useState<Settings | null>(null);
  const v = draft ?? s.data;
  const save = useAct<Settings, Settings>('PUT', '/api/admin/settings', (x) => x);
  if (!v) return <Empty>Chargement…</Empty>;
  const upd = (patch: Partial<Settings>) => setDraft({ ...v, ...patch });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(v);
      }}
    >
      <Card title="Alertes dans Chat" id="set-chat">
        <label>
          <input
            type="checkbox"
            checked={v.alerts.announceWon}
            onChange={(e) => upd({ alerts: { ...v.alerts, announceWon: e.target.checked } })}
          />{' '}
          Annoncer les gains
        </label>
        <br />
        <label>
          <input
            type="checkbox"
            checked={v.alerts.announceLost}
            onChange={(e) => upd({ alerts: { ...v.alerts, announceLost: e.target.checked } })}
          />{' '}
          Annoncer les pertes, avec le motif
        </label>
        <Field
          label="Canal Chat (URN)"
          hint="Par exemple urn:tunako:acme:chat:channel:ventes. Vide : aucune annonce."
        >
          {(id) => (
            <input
              id={id}
              className="tk-input"
              value={v.alerts.channelUrn ?? ''}
              onChange={(e) => upd({ alerts: { ...v.alerts, channelUrn: e.target.value || null } })}
            />
          )}
        </Field>
      </Card>
      <Card title="Règles" id="set-rules">
        <label>
          <input
            type="checkbox"
            checked={v.requireFollowUp}
            onChange={(e) => upd({ requireFollowUp: e.target.checked })}
          />{' '}
          Chaque opportunité ouverte a une prochaine relance
        </label>
      </Card>
      <Card title="Invoicerr" id="set-inv">
        <Field label="Création du client dans Invoicerr">
          {(id) => (
            <select
              id={id}
              value={v.invoicerr.createCustomer}
              onChange={(e) => upd({ invoicerr: { ...v.invoicerr, createCustomer: e.target.value } })}
            >
              <option value="on-proposal">À l'étape qui fait des devis</option>
              <option value="on-win">À la victoire</option>
              <option value="manual">Jamais tout seul</option>
            </select>
          )}
        </Field>
        <label>
          <input
            type="checkbox"
            checked={v.invoicerr.unpaidBanner.enabled}
            onChange={(e) =>
              upd({
                invoicerr: {
                  ...v.invoicerr,
                  unpaidBanner: { ...v.invoicerr.unpaidBanner, enabled: e.target.checked },
                },
              })
            }
          />{' '}
          Bandeau Impayé
        </label>
        <div className="cr-grid2">
          <Field label="Impayé au-delà de (jours)">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                type="number"
                min={1}
                value={v.invoicerr.unpaidBanner.afterDays}
                onChange={(e) =>
                  upd({
                    invoicerr: {
                      ...v.invoicerr,
                      unpaidBanner: { ...v.invoicerr.unpaidBanner, afterDays: Number(e.target.value) },
                    },
                  })
                }
              />
            )}
          </Field>
          <Field label="Part de l'acompte (%)">
            {(id) => (
              <input
                id={id}
                className="tk-input"
                type="number"
                min={1}
                max={100}
                value={v.invoicerr.depositSharePercent}
                onChange={(e) =>
                  upd({ invoicerr: { ...v.invoicerr, depositSharePercent: Number(e.target.value) } })
                }
              />
            )}
          </Field>
        </div>
        <label>
          <input
            type="checkbox"
            checked={v.invoicerr.blockQuotesWhenUnpaid}
            onChange={(e) => upd({ invoicerr: { ...v.invoicerr, blockQuotesWhenUnpaid: e.target.checked } })}
          />{' '}
          Bloquer les nouveaux devis d'un compte impayé
        </label>
      </Card>
      <ErrorLine error={save.error} />
      <button type="submit" className="tk-btn tk-btn--primary" disabled={save.isPending}>
        Enregistrer les réglages
      </button>{' '}
      {save.isSuccess && <Badge tone="success">Enregistré</Badge>}
    </form>
  );
}

// ---- connectors ----

interface Conn {
  enabled: boolean;
  baseUrl?: string | null;
  apiKeySet: boolean;
  provider?: string;
}

function Connector({ kind }: { kind: 'invoicerr' | 'company-register' }) {
  const c = useGet<Conn>(`/api/admin/connectors/${kind}`);
  const [f, setF] = useState<{ enabled?: boolean; baseUrl?: string; apiKey: string; provider?: string }>({
    apiKey: '',
  });
  const [result, setResult] = useState<string | null>(null);
  const crm = useCrm();
  const save = useAct('PUT', `/api/admin/connectors/${kind}`, () => ({
    enabled: f.enabled ?? c.data?.enabled ?? false,
    baseUrl: f.baseUrl ?? c.data?.baseUrl ?? '',
    ...(kind === 'company-register'
      ? { provider: f.provider ?? c.data?.provider ?? 'fr-recherche-entreprises' }
      : {}),
    ...(f.apiKey ? { apiKey: f.apiKey } : {}),
  }));
  if (!c.data) return <Empty>Chargement…</Empty>;
  const provider = f.provider ?? c.data.provider ?? 'fr-recherche-entreprises';
  return (
    <Card
      title={kind === 'invoicerr' ? 'Invoicerr' : "Registre public d'entreprises"}
      id={`conn-${kind}`}
      aside={c.data.enabled ? <Badge tone="success">Activé</Badge> : <Badge>Désactivé</Badge>}
    >
      <label>
        <input
          type="checkbox"
          checked={f.enabled ?? c.data.enabled}
          onChange={(e) => setF({ ...f, enabled: e.target.checked })}
        />{' '}
        Activer le connecteur
      </label>
      {kind === 'company-register' && (
        <Field label="Fournisseur" hint="Seul le registre public est proposé : pas de fournisseur payant.">
          {(id) => (
            <select id={id} value={provider} onChange={(e) => setF({ ...f, provider: e.target.value })}>
              <option value="fr-recherche-entreprises">Recherche d'entreprises (France)</option>
              <option value="custom">Adresse personnalisée</option>
            </select>
          )}
        </Field>
      )}
      {(kind === 'invoicerr' || provider === 'custom') && (
        <Field label="Adresse (https)">
          {(id) => (
            <input
              id={id}
              className="tk-input"
              value={f.baseUrl ?? c.data?.baseUrl ?? ''}
              onChange={(e) => setF({ ...f, baseUrl: e.target.value })}
            />
          )}
        </Field>
      )}
      <Field
        label="Clé d'API"
        hint={
          c.data.apiKeySet
            ? "Une clé est enregistrée. Elle ne s'affiche jamais ; saisissez-en une autre pour la remplacer."
            : "Chiffrée à l'enregistrement. La référence à un secret Vault arrive avec Vault."
        }
      >
        {(id) => (
          <input
            id={id}
            className="tk-input"
            type="password"
            autoComplete="off"
            value={f.apiKey}
            onChange={(e) => setF({ ...f, apiKey: e.target.value })}
          />
        )}
      </Field>
      <ErrorLine error={save.error} />
      {result && <p role="status">{result}</p>}
      <div className="cr-actions">
        <button
          type="button"
          className="tk-btn tk-btn--primary"
          onClick={() => save.mutate(undefined, { onSuccess: () => setF({ apiKey: '' }) })}
        >
          Enregistrer
        </button>
        <button
          type="button"
          className="tk-btn"
          onClick={async () => {
            try {
              const r = await crm.send<{ ok: boolean; status?: number; message?: string }>(
                'POST',
                `/api/admin/connectors/${kind}/test`,
              );
              setResult(r.ok ? 'Connexion réussie.' : `Échec (${r.status ?? ''}) ${r.message ?? ''}`);
            } catch {
              setResult("Aucun connecteur n'est enregistré.");
            }
          }}
        >
          Tester la connexion
        </button>
      </div>
    </Card>
  );
}

// ---- reassignment ----

function Reassign() {
  const { people, nameOf } = useDirectory();
  const hist = useGet<{
    items: Array<{
      id: string;
      fromUserId: string;
      toUserId: string;
      counts: Record<string, number>;
      at: string;
      reason?: string;
      dryRun?: boolean;
    }>;
  }>('/api/admin/reassignments');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [last, setLast] = useState<string | null>(null);
  const go = useAct<{ counts: Record<string, number>; dryRun: boolean }, boolean>(
    'POST',
    '/api/admin/reassignments',
    (dryRun) => ({ fromUserId: from, toUserId: to, dryRun }),
  );
  const pick = (value: string, set: (v: string) => void, label: string) => (
    <Field label={label}>
      {(id) => (
        <select id={id} value={value} onChange={(e) => set(e.target.value)}>
          <option value="">Choisir…</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
  const sum = (c: Record<string, number>) =>
    `${c.accounts} comptes, ${c.contacts} contacts, ${c.opportunities} opportunités, ${c.leads} leads, ${c.tasks} tâches`;
  return (
    <>
      <Card
        title="Réaffecter un portefeuille"
        id="reassign"
        aside="Au départ d'un commercial ou pendant une absence"
      >
        <div className="cr-grid2">
          {pick(from, setFrom, 'De')}
          {pick(to, setTo, 'Vers')}
        </div>
        {last && <p role="status">{last}</p>}
        <ErrorLine error={go.error} />
        <div className="cr-actions">
          <button
            type="button"
            className="tk-btn"
            disabled={!from || !to}
            onClick={async () => {
              const r = await go.mutateAsync(true);
              setLast(`À faire : ${sum(r.counts)}.`);
            }}
          >
            Compter sans changer
          </button>
          <button
            type="button"
            className="tk-btn tk-btn--primary"
            disabled={!from || !to}
            onClick={async () => {
              const r = await go.mutateAsync(false);
              setLast(`Fait : ${sum(r.counts)}.`);
            }}
          >
            Réaffecter
          </button>
        </div>
      </Card>
      <Card title="Réaffectations faites" id="reassign-history">
        <ul className="cr-rows">
          {hist.data?.items.map((r) => (
            <li key={r.id}>
              <div className="grow">
                {nameOf(r.fromUserId)} vers {nameOf(r.toUserId)} <Badge>{r.reason}</Badge>{' '}
                {r.dryRun && <Badge tone="warning">Simulation</Badge>}
                <div className="cr-label">
                  {when(r.at)} · {sum(r.counts)}
                </div>
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}

// ---- data and audit ----

function DataSection() {
  const crm = useCrm();
  return (
    <Card title="Import et export" id="data">
      <p>
        <Link className="tk-btn tk-btn--primary" to="/import">
          Importer un fichier CSV
        </Link>
      </p>
      <div className="cr-actions">
        {['accounts', 'contacts', 'opportunities'].map((o) => (
          <button
            key={o}
            type="button"
            className="tk-btn"
            onClick={() => crm.download(`/api/export/${o}`, `${o}.csv`)}
          >
            Exporter les {o === 'accounts' ? 'comptes' : o === 'contacts' ? 'contacts' : 'opportunités'} (CSV)
          </button>
        ))}
      </div>
      <p className="cr-hint">
        Les exports gardent des identifiants stables : un import ultérieur met à jour au lieu de dupliquer.
      </p>
    </Card>
  );
}

function Audit() {
  const [type, setType] = useState('');
  const a = useGet<{
    items: Array<{
      id: string;
      at: string;
      type: string;
      actorId: string;
      subject?: string | null;
      detail: Record<string, unknown>;
    }>;
  }>(`/api/admin/audit?limit=50${type ? `&type=${encodeURIComponent(type)}` : ''}`);
  const { nameOf } = useDirectory();
  return (
    <Card title="Journal du CRM" id="audit">
      <Field label="Filtrer par type">
        {(id) => (
          <input
            id={id}
            className="tk-input"
            placeholder="export.csv, owner.changed, quote.override…"
            value={type}
            onChange={(e) => setType(e.target.value)}
          />
        )}
      </Field>
      <table className="cr-table">
        <caption className="tk-sr-only">Journal</caption>
        <thead>
          <tr>
            <th scope="col">Quand</th>
            <th scope="col">Qui</th>
            <th scope="col">Quoi</th>
            <th scope="col">Détail</th>
          </tr>
        </thead>
        <tbody>
          {a.data?.items.map((e) => (
            <tr key={e.id}>
              <td>{when(e.at)}</td>
              <td>{nameOf(e.actorId)}</td>
              <td>{e.type}</td>
              <td className="cr-label">{JSON.stringify(e.detail).slice(0, 160)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

export function Admin() {
  const { section } = useParams();
  const nav = useNavigate();
  const config = useConfigCrm();
  const role = config.data?.role;
  if (!config.data) return <Empty>Chargement…</Empty>;
  if (role !== 'admin' && role !== 'manager')
    return <Empty>L'administration est réservée aux responsables et aux administrateurs.</Empty>;
  const admin = role === 'admin';
  if (!section) return <Navigate to={admin ? '/admin/pipelines' : '/admin/reassign'} replace />;
  const allowed = admin ? SECTIONS : SECTIONS.filter(([k]) => ['reassign', 'data'].includes(k));
  return (
    <>
      <PageHead title="Administration du CRM" sub="Étapes, motifs, champs, équipes, connecteurs et journal" />
      <div className="cr-side">
        <nav aria-label="Administration">
          <ul>
            {allowed.map(([key, label]) => (
              <li key={key}>
                <button type="button" aria-current={section === key} onClick={() => nav(`/admin/${key}`)}>
                  {label}
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <div>
          {section === 'pipelines' && <Pipelines config={config.data} />}
          {section === 'reasons' && (
            <Reasons key={JSON.stringify(config.data.reasons)} config={config.data} />
          )}
          {section === 'fields' && <Fields config={config.data} />}
          {section === 'teams' && <Teams />}
          {section === 'settings' && <SettingsForm />}
          {section === 'connectors' && (
            <>
              <Connector kind="invoicerr" />
              <Connector kind="company-register" />
            </>
          )}
          {section === 'reassign' && <Reassign />}
          {section === 'data' && <DataSection />}
          {section === 'audit' && <Audit />}
        </div>
      </div>
    </>
  );
}
