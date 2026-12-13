import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { apiBody, Badge, Card, Empty, ErrorLine, PageHead, useAct, useCrm, useGet } from '../lib';

interface Imp {
  id: string;
  type: string;
  status: 'uploaded' | 'mapped' | 'checked' | 'running' | 'done' | 'failed';
  fileName: string;
  rows: number;
  delimiter?: string;
  encoding?: string;
  columns: Array<{
    index: number;
    header: string;
    example?: string | null;
    target: string;
    state: string;
    suggested?: boolean;
  }>;
  preview: Array<Record<string, string>>;
  duplicates: Array<{
    row: number;
    object: string;
    reason: string;
    rowLabel?: string;
    existing: { name: string };
    decision: string;
  }>;
  report?: {
    created: number;
    updated: number;
    skipped: number;
    errors: number;
    rows: Array<{ row: number; object: string; result: string; detail?: string }>;
  } | null;
  progress?: number | null;
}

const TYPES: Array<[string, string]> = [
  ['accounts-contacts', 'Comptes avec leur contact'],
  ['accounts', 'Comptes'],
  ['contacts', 'Contacts'],
  ['opportunities', 'Opportunités'],
];
const TARGETS = [
  'ignore',
  'account.name',
  'account.siren',
  'account.vatNumber',
  'account.sector',
  'account.legalForm',
  'account.phone',
  'account.website',
  'account.billingEmail',
  'account.owner',
  'account.tags',
  'account.address.line1',
  'account.address.line2',
  'account.address.postalCode',
  'account.address.city',
  'account.address.country',
  'contact.name',
  'contact.firstName',
  'contact.lastName',
  'contact.jobTitle',
  'contact.role',
  'contact.email',
  'contact.phone',
  'opportunity.name',
  'opportunity.amount',
  'opportunity.expectedCloseOn',
  'opportunity.stage',
  'opportunity.owner',
];
const LABEL: Record<string, string> = {
  ignore: 'Ignorer',
  'new-custom-field': 'Nouveau champ personnalisé',
  'account.name': 'Compte : raison sociale',
  'account.siren': 'Compte : SIREN',
  'account.vatNumber': 'Compte : n° de TVA',
  'account.sector': 'Compte : secteur',
  'account.legalForm': 'Compte : forme juridique',
  'account.phone': 'Compte : téléphone',
  'account.website': 'Compte : site web',
  'account.billingEmail': 'Compte : e-mail de facturation',
  'account.owner': 'Compte : responsable',
  'account.tags': 'Compte : étiquettes',
  'account.address.line1': 'Compte : adresse',
  'account.address.line2': "Compte : complément d'adresse",
  'account.address.postalCode': 'Compte : code postal',
  'account.address.city': 'Compte : ville',
  'account.address.country': 'Compte : pays',
  'contact.name': 'Contact : nom complet',
  'contact.firstName': 'Contact : prénom',
  'contact.lastName': 'Contact : nom',
  'contact.jobTitle': 'Contact : poste',
  'contact.role': 'Contact : rôle',
  'contact.email': 'Contact : e-mail',
  'contact.phone': 'Contact : téléphone',
  'opportunity.name': 'Opportunité : nom',
  'opportunity.amount': 'Opportunité : montant',
  'opportunity.expectedCloseOn': 'Opportunité : clôture prévue',
  'opportunity.stage': 'Opportunité : étape',
  'opportunity.owner': 'Opportunité : responsable',
};
const STEPS = ['Fichier', 'Colonnes', 'Doublons', 'Import et rapport'];
const REASON: Record<string, string> = {
  'same-siren': 'même SIREN',
  'same-email': 'même adresse',
  'similar-name': 'nom proche',
};
const DECISION: Record<string, string> = {
  'keep-existing': "Garder l'existant",
  'update-existing': "Compléter l'existant",
  'import-anyway': 'Importer quand même',
};

export function Import() {
  const crm = useCrm();
  const file = useRef<HTMLInputElement>(null);
  const [type, setType] = useState('accounts-contacts');
  const [id, setId] = useState<string | null>(null);
  const [targets, setTargets] = useState<Record<number, string>>({});
  const [error, setError] = useState<unknown>(null);
  const imp = useGet<Imp>(id ? `/api/imports/${id}` : null, { refetchMs: id ? 1500 : undefined });
  const past = useGet<Imp[]>('/api/imports');
  const i = imp.data;
  const mapping = useAct<Imp>('PUT', `/api/imports/${id}/mapping`, () => ({
    columns: Object.entries(targets).map(([index, target]) => ({ index: Number(index), target })),
    remember: true,
  }));
  const check = useAct<Imp>('POST', `/api/imports/${id}/duplicates`);
  const decide = useAct(
    'PUT',
    `/api/imports/${id}/decisions`,
    (v: { defaultDecision?: string; decisions?: Array<{ row: number; decision: string }> }) => v,
  );
  const run = useAct('POST', `/api/imports/${id}/run`);
  const step = !i ? 0 : i.status === 'uploaded' || i.status === 'mapped' ? 1 : i.status === 'checked' ? 2 : 3;

  const start = async () => {
    const f = file.current?.files?.[0];
    if (!f) return;
    setError(null);
    try {
      const r = await crm.upload<Imp>('/api/imports', { type }, f);
      setTargets(
        Object.fromEntries(
          r.columns.map((c) => [
            c.index,
            c.target === 'ignore' && c.state === 'unknown' ? 'ignore' : c.target,
          ]),
        ),
      );
      setId(r.id);
    } catch (e) {
      setError(e);
    }
  };

  return (
    <>
      <PageHead
        title="Import et fusion"
        sub="Importez des comptes, contacts ou opportunités depuis un fichier CSV, sans doublon."
        actions={
          <Link className="tk-btn" to="/admin">
            Administration
          </Link>
        }
      />
      <ol className="cr-track" aria-label="Étapes de l'import" style={{ marginBottom: 16 }}>
        {STEPS.map((s, n) => (
          <li
            key={s}
            data-state={n < step ? 'done' : n === step ? 'current' : 'upcoming'}
            aria-current={n === step ? 'step' : undefined}
          >
            <span className="dot">{n < step ? '✓' : n + 1}</span>
            <span>
              <strong>{s}</strong>
            </span>
          </li>
        ))}
      </ol>
      {!i && (
        <Card title="1. Choisir le fichier" id="imp-file">
          <div className="cr-filters">
            <label className="cr-field">
              <span>Ce que contiennent les lignes</span>
              <select value={type} onChange={(e) => setType(e.target.value)}>
                {TYPES.map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label className="cr-field">
              <span>Fichier CSV (10 Mo et 10 000 lignes au plus)</span>
              <input ref={file} type="file" accept=".csv,text/csv" />
            </label>
            <button type="button" className="tk-btn tk-btn--primary" onClick={start}>
              Lire le fichier
            </button>
          </div>
          <ErrorLine error={error} />
          {past.data && past.data.length > 0 && (
            <>
              <h3 className="cr-label">Imports précédents</h3>
              <ul className="cr-rows">
                {past.data.map((p) => (
                  <li key={p.id}>
                    <div className="grow">
                      {p.fileName} · {p.rows} lignes
                    </div>
                    <Badge tone={p.status === 'done' ? 'success' : 'neutral'}>{p.status}</Badge>
                    <button type="button" className="tk-btn tk-btn--small" onClick={() => setId(p.id)}>
                      Ouvrir
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Card>
      )}
      {i && step === 1 && (
        <Card
          title="2. Associer les colonnes"
          id="imp-map"
          aside={`${i.fileName} · ${i.rows} lignes · séparateur ${i.delimiter}, ${i.encoding}`}
        >
          <table className="cr-table">
            <caption className="tk-sr-only">Colonnes du fichier</caption>
            <thead>
              <tr>
                <th scope="col">Colonne</th>
                <th scope="col">Exemple</th>
                <th scope="col">Champ du CRM</th>
              </tr>
            </thead>
            <tbody>
              {i.columns.map((c) => (
                <tr key={c.index}>
                  <th scope="row">{c.header}</th>
                  <td>{c.example}</td>
                  <td>
                    <select
                      aria-label={`Champ pour la colonne ${c.header}`}
                      value={targets[c.index] ?? 'ignore'}
                      onChange={(e) => setTargets({ ...targets, [c.index]: e.target.value })}
                    >
                      {[...TARGETS, ...Object.values(targets).filter((t) => t.startsWith('custom.'))]
                        .filter((t, n, a) => a.indexOf(t) === n)
                        .map((t) => (
                          <option key={t} value={t}>
                            {LABEL[t] ?? t}
                          </option>
                        ))}
                    </select>{' '}
                    {c.suggested && <Badge tone="info">Suggéré</Badge>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <ErrorLine error={mapping.error ?? check.error} />
          <div className="cr-actions">
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              onClick={async () => {
                try {
                  await mapping.mutateAsync(undefined);
                  await check.mutateAsync(undefined);
                } catch {
                  /* shown above */
                }
              }}
            >
              Vérifier les doublons
            </button>
            <button type="button" className="tk-btn" onClick={() => setId(null)}>
              Recommencer
            </button>
          </div>
          {i.preview.length > 0 && (
            <p className="cr-hint">Aperçu : {i.preview.length} premières lignes lues.</p>
          )}
        </Card>
      )}
      {i && step === 2 && (
        <Card
          title="3. Doublons à traiter"
          id="imp-dups"
          aside={`${i.duplicates.length} ligne(s) existent déjà`}
        >
          {i.duplicates.length === 0 ? (
            <Empty>Aucun doublon : toutes les lignes seront créées.</Empty>
          ) : (
            <table className="cr-table">
              <caption className="tk-sr-only">Doublons</caption>
              <thead>
                <tr>
                  <th scope="col">Ligne</th>
                  <th scope="col">Dans le fichier</th>
                  <th scope="col">Existe déjà</th>
                  <th scope="col">Que faire</th>
                </tr>
              </thead>
              <tbody>
                {i.duplicates.map((d) => (
                  <tr key={`${d.row}-${d.object}`}>
                    <td>{d.row}</td>
                    <td>{d.rowLabel}</td>
                    <td>
                      {d.existing.name} <Badge tone="warning">{REASON[d.reason]}</Badge>
                    </td>
                    <td>
                      <select
                        aria-label={`Décision pour la ligne ${d.row}`}
                        value={d.decision}
                        onChange={(e) =>
                          decide.mutate({ decisions: [{ row: d.row, decision: e.target.value }] })
                        }
                      >
                        {Object.entries(DECISION).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <ErrorLine error={run.error} />
          <div className="cr-actions">
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              onClick={() => run.mutate(undefined)}
              disabled={run.isPending}
            >
              Lancer l'import
            </button>
            <button type="button" className="tk-btn" onClick={() => setId(null)}>
              Annuler
            </button>
          </div>
        </Card>
      )}
      {i && step === 3 && (
        <Card
          title="4. Rapport"
          id="imp-report"
          aside={i.status === 'running' ? `En cours : ${i.progress ?? 0} / ${i.rows}` : undefined}
        >
          {i.status === 'running' && <p aria-live="polite">Import en cours…</p>}
          {i.status === 'failed' && <p className="tk-error">L'import a échoué.</p>}
          {i.report && (
            <>
              <div className="cr-kpis">
                <div className="cr-kpi">
                  <span>Créés</span>
                  <strong>{i.report.created}</strong>
                </div>
                <div className="cr-kpi">
                  <span>Mis à jour</span>
                  <strong>{i.report.updated}</strong>
                </div>
                <div className="cr-kpi">
                  <span>Ignorés</span>
                  <strong>{i.report.skipped}</strong>
                </div>
                <div className="cr-kpi">
                  <span>En erreur</span>
                  <strong>{i.report.errors}</strong>
                </div>
              </div>
              {i.report.errors > 0 && (
                <>
                  <ul className="cr-rows">
                    {i.report.rows
                      .filter((r) => r.result === 'error')
                      .slice(0, 20)
                      .map((r) => (
                        <li key={r.row}>
                          Ligne {r.row} : {r.detail}
                        </li>
                      ))}
                  </ul>
                  <button
                    type="button"
                    className="tk-btn"
                    onClick={() => crm.download(`/api/imports/${i.id}/errors`, 'lignes-en-erreur.csv')}
                  >
                    Télécharger les lignes en erreur
                  </button>{' '}
                </>
              )}
              <Link className="tk-btn" to={`/accounts?importId=${i.id}`}>
                Voir les comptes importés
              </Link>{' '}
              <button type="button" className="tk-btn" onClick={() => setId(null)}>
                Nouvel import
              </button>
            </>
          )}
        </Card>
      )}
      <ErrorLine error={apiBody(imp.error) ? imp.error : null} />
    </>
  );
}
