import { useUser } from '@tunako/react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  apiBody,
  Badge,
  Card,
  dayShort,
  Empty,
  ErrorLine,
  eur,
  Field,
  Modal,
  type Opportunity,
  PageHead,
  type Pipeline as PipelineT,
  type Stage,
  useAct,
  useConfigCrm,
  useCrm,
  useGet,
} from '../lib';

interface Board {
  pipelineId: string;
  columns: Array<{
    stage: Stage;
    count: number;
    amount: number;
    weighted: number;
    items: Opportunity[];
    hasMore: boolean;
  }>;
  totals: { open: number; amount: number; weighted: number };
}

/** The reason asked to close an opportunity: a win or a loss list, and a free note. */
export function ReasonModal({
  opp,
  stage,
  onClose,
  onDone,
}: {
  opp: Opportunity;
  stage: Stage;
  onClose: () => void;
  onDone: () => void;
}) {
  const cfg = useConfigCrm();
  const list =
    (stage.kind === 'won' ? cfg.data?.reasons.win : cfg.data?.reasons.loss)?.filter(
      (r) => r.active !== false,
    ) ?? [];
  const required = cfg.data?.reasons.required ?? true;
  const [reasonId, setReasonId] = useState('');
  const [note, setNote] = useState('');
  const move = useAct('POST', `/api/opportunities/${opp.id}/stage`, () => ({
    stageId: stage.id,
    reasonId: reasonId || undefined,
    note: note || undefined,
  }));
  const won = stage.kind === 'won';
  return (
    <Modal title={won ? 'Motif de gain' : 'Motif de perte'} onClose={onClose} wide>
      <p className="cr-sub">
        « {opp.name} », {opp.accountName}, {eur(opp.amount)}
      </p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await move.mutateAsync(undefined);
            onDone();
          } catch {
            /* shown below */
          }
        }}
      >
        <fieldset className="cr-choice">
          <legend>
            Pourquoi l'opportunité est-elle {won ? 'gagnée' : 'perdue'} ?{' '}
            {required && <span className="cr-req">(obligatoire)</span>}
          </legend>
          {list.map((r) => (
            <label key={r.id}>
              <input
                type="radio"
                name="reason"
                value={r.id}
                checked={reasonId === r.id}
                onChange={() => setReasonId(r.id)}
                required={required}
              />
              {r.name}
            </label>
          ))}
        </fieldset>
        <Field label="Précisions (facultatif)">
          {(id) => <textarea id={id} rows={3} value={note} onChange={(e) => setNote(e.target.value)} />}
        </Field>
        <p className="cr-hint">
          Le motif sera publié dans le canal des ventes (Chat) et alimente les rapports.
        </p>
        <ErrorLine error={move.error} />
        <div className="cr-modal__foot">
          <button type="button" className="tk-btn" onClick={onClose}>
            Annuler, laisser dans « {opp.stageName} »
          </button>
          <button
            type="submit"
            className={`tk-btn ${won ? 'tk-btn--primary' : ''}`}
            disabled={move.isPending}
          >
            {won ? 'Confirmer le gain' : 'Confirmer la perte'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function Deal({ o, stages, onMove }: { o: Opportunity; stages: Stage[]; onMove: (stage: Stage) => void }) {
  const late = (o.followUp?.overdueDays ?? 0) > 0;
  return (
    <div
      className="cr-deal"
      role="group"
      aria-label={o.name}
      draggable
      onDragStart={(e) => e.dataTransfer.setData('text/plain', o.id)}
    >
      <small>{o.accountName ?? 'Sans compte'}</small>
      <strong>
        <Link to={`/opportunities/${o.id}`}>{o.name}</Link>
      </strong>
      <div className="cr-deal__row">
        <span>{eur(o.amount, o.currency)}</span>
        <span className="cr-label">{o.ownerName}</span>
      </div>
      <div className="cr-label">
        {o.status !== 'open' ? (
          `${o.status === 'won' ? 'Signé' : 'Perdu'} le ${o.closedOn ? dayShort(o.closedOn) : ''}`
        ) : o.followUp ? (
          <Badge tone={late ? 'danger' : 'neutral'}>
            {late
              ? `Relance en retard de ${o.followUp.overdueDays} j`
              : `Relance ${dayShort(o.followUp.dueOn)}`}
          </Badge>
        ) : (
          <Badge tone="danger">Pas de relance</Badge>
        )}
      </div>
      <select
        className="move"
        aria-label={`Déplacer ${o.name} vers une étape`}
        value={o.stageId}
        onChange={(e) => onMove(stages.find((s) => s.id === e.target.value) as Stage)}
      >
        {stages.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </select>
    </div>
  );
}

export function Pipeline({ mode }: { mode: 'board' | 'list' }) {
  const nav = useNavigate();
  const user = useUser();
  const crm = useCrm();
  const cfg = useConfigCrm();
  const pipelines: PipelineT[] = cfg.data?.pipelines ?? [];
  const [pipelineId, setPipelineId] = useState('');
  const [mine, setMine] = useState(false);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('open');
  const [asking, setAsking] = useState<{ opp: Opportunity; stage: Stage } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const pid = pipelineId || pipelines[0]?.id || '';
  const filters = `${q ? `&q=${encodeURIComponent(q)}` : ''}`;
  const board = useGet<Board>(
    mode === 'board' && pid ? `/api/pipelines/${pid}/board?perColumn=10${filters}` : null,
  );
  const list = useGet<{ items: Opportunity[]; totals: { count: number; amount: number; weighted: number } }>(
    mode === 'list'
      ? `/api/opportunities?limit=100&status=${status}${pid ? `&pipelineId=${pid}` : ''}${filters}`
      : null,
  );
  const stages = pipelines.find((p) => p.id === pid)?.stages ?? [];
  const move = useAct<unknown, { id: string; stageId: string }>(
    'POST',
    (v) => `/api/opportunities/${v.id}/stage`,
    (v) => ({ stageId: v.stageId }),
  );
  const totals = mode === 'board' ? board.data?.totals : undefined;

  const drop = async (opp: Opportunity, stage: Stage) => {
    setErr(null);
    if (stage.id === opp.stageId) return;
    if (stage.kind !== 'open') return setAsking({ opp, stage });
    try {
      await move.mutateAsync({ id: opp.id, stageId: stage.id });
    } catch (e) {
      setErr(e);
    }
  };

  const save = async () => {
    const name = window.prompt('Nom de la vue enregistrée');
    if (name)
      await crm.send('POST', '/api/views', {
        name,
        object: 'opportunity',
        filters: { ...(q ? { q } : {}), ...(pid ? { pipelineId: pid } : {}) },
      });
  };

  return (
    <>
      <PageHead
        title={mode === 'board' ? 'Pipeline' : 'Opportunités'}
        sub={
          mode === 'board'
            ? totals
              ? `${totals.open} opportunités ouvertes · ${eur(totals.amount)} · pondéré ${eur(totals.weighted)}`
              : undefined
            : list.data
              ? `${list.data.totals.count} opportunités · ${eur(list.data.totals.amount)} · pondéré ${eur(list.data.totals.weighted)}`
              : undefined
        }
        actions={
          <div role="group" aria-label="Affichage" className="cr-actions">
            <button
              type="button"
              className="tk-btn"
              aria-pressed={mode === 'board'}
              onClick={() => nav('/pipeline')}
            >
              Tableau
            </button>
            <button
              type="button"
              className="tk-btn"
              aria-pressed={mode === 'list'}
              onClick={() => nav('/opportunities')}
            >
              Liste
            </button>
          </div>
        }
      />
      <div className="cr-filters">
        {pipelines.length > 1 && (
          <Field label="Pipeline">
            {(id) => (
              <select id={id} value={pid} onChange={(e) => setPipelineId(e.target.value)}>
                {pipelines.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        {mode === 'list' && (
          <Field label="Statut">
            {(id) => (
              <select id={id} value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="open">Ouvertes</option>
                <option value="won">Gagnées</option>
                <option value="lost">Perdues</option>
                <option value="all">Toutes</option>
              </select>
            )}
          </Field>
        )}
        <Field label="Recherche">
          {(id) => (
            <input
              id={id}
              className="tk-input"
              type="search"
              placeholder="Compte ou opportunité"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          )}
        </Field>
        <label className="cr-field">
          <span>
            <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> Mes
            opportunités
          </span>
        </label>
        <button type="button" className="tk-btn" onClick={save}>
          Enregistrer ce filtre
        </button>
      </div>
      <ErrorLine error={err ?? (apiBody(move.error) ? move.error : null)} />
      {mode === 'board' ? (
        !board.data ? (
          <Empty>Chargement du pipeline…</Empty>
        ) : (
          // The columns scroll sideways: the board takes the keyboard focus so the arrow keys reach what is off screen
          // (axe: scrollable-region-focusable).
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be focusable
          <div className="cr-board" role="region" aria-label="Colonnes du pipeline" tabIndex={0}>
            {board.data.columns.map((c) => (
              <section
                key={c.stage.id}
                className="cr-col"
                aria-label={c.stage.name}
                data-over={over === c.stage.id}
                onDragOver={(e) => {
                  e.preventDefault();
                  setOver(c.stage.id);
                }}
                onDragLeave={() => setOver(null)}
                onDrop={(e) => {
                  e.preventDefault();
                  setOver(null);
                  const id = e.dataTransfer.getData('text/plain');
                  const opp = board.data?.columns.flatMap((x) => x.items).find((o) => o.id === id);
                  if (opp) void drop(opp, c.stage);
                }}
              >
                <div className="cr-col__head">
                  <h3>
                    {c.stage.name}
                    <span className="cr-label">{c.stage.probability} %</span>
                  </h3>
                  <p>
                    {c.count} opportunités · {eur(c.amount)}
                    {c.stage.kind === 'open' && <> · pondéré {eur(c.weighted)}</>}
                  </p>
                </div>
                {c.items
                  .filter((o) => !mine || o.ownerId === user.id)
                  .map((o) => (
                    <Deal key={o.id} o={o} stages={stages} onMove={(s) => void drop(o, s)} />
                  ))}
                {c.items.length === 0 && <Empty>Aucune opportunité.</Empty>}
                {c.hasMore && (
                  <Link className="tk-btn tk-btn--ghost" to={`/opportunities?stageId=${c.stage.id}`}>
                    Afficher les autres
                  </Link>
                )}
              </section>
            ))}
          </div>
        )
      ) : (
        <Card>
          {!list.data ? (
            <Empty>Chargement…</Empty>
          ) : list.data.items.length === 0 ? (
            <Empty>Aucune opportunité ne correspond.</Empty>
          ) : (
            <table className="cr-table">
              <caption className="tk-sr-only">Liste des opportunités</caption>
              <thead>
                <tr>
                  <th scope="col">Opportunité</th>
                  <th scope="col">Compte</th>
                  <th scope="col" className="num">
                    Montant
                  </th>
                  <th scope="col">Étape</th>
                  <th scope="col">Clôture</th>
                  <th scope="col">Responsable</th>
                  <th scope="col">Relance</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <Link to={`/opportunities/${o.id}`}>{o.name}</Link>
                    </td>
                    <td>{o.accountName}</td>
                    <td className="num">{eur(o.amount, o.currency)}</td>
                    <td>
                      <Badge tone={o.status === 'won' ? 'success' : o.status === 'lost' ? 'danger' : 'info'}>
                        {o.stageName} {o.probability} %
                      </Badge>
                    </td>
                    <td>{dayShort(o.expectedCloseOn)}</td>
                    <td>{o.ownerName}</td>
                    <td>
                      {o.followUp ? (
                        dayShort(o.followUp.dueOn)
                      ) : o.status === 'open' ? (
                        <Badge tone="danger">Pas de relance</Badge>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      )}
      {asking && (
        <ReasonModal
          opp={asking.opp}
          stage={asking.stage}
          onClose={() => setAsking(null)}
          onDone={() => setAsking(null)}
        />
      )}
    </>
  );
}
