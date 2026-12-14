import { useConfig } from '@tunako/react';
import { useState } from 'react';
import { Link } from 'react-router';
import {
  Avatar,
  Badge,
  Card,
  dayFull,
  Empty,
  eur,
  type FollowUp,
  type Opportunity,
  PageHead,
  useGet,
} from '../lib';

interface Dash {
  scope: { teamId?: string | null; teamName?: string | null; pipelineId: string; updatedAt: string };
  figures: {
    openPipeline: { amount: number; count: number };
    weightedForecast: { amount: number; until: string };
    wonThisMonth: { amount: number; count: number };
    followUps: { toDo: number; late: number };
  };
  byStage: Array<{
    stageId: string;
    name: string;
    probability: number;
    count: number;
    amount: number;
    weighted: number;
  }>;
  closedThisMonth: { won: { count: number; amount: number }; lost: { count: number; amount: number } };
  forecastByMonth: Array<{ month: string; amount: number; weighted: number }>;
  followUps: Array<{
    opportunity: Opportunity;
    followUp: FollowUp;
    contactName?: string | null;
    phone?: string | null;
    email?: string | null;
  }>;
  withoutFollowUp: { count: number; amount: number; items: Opportunity[] };
}

const monthLabel = (m: string) =>
  new Date(`${m}-15T12:00:00`).toLocaleDateString('fr-FR', { month: 'short', year: 'numeric' });

export function Dashboard() {
  const [pipelineId, setPipelineId] = useState('');
  const d = useGet<Dash>(`/api/dashboard${pipelineId ? `?pipelineId=${pipelineId}` : ''}`);
  const cfg = useConfig();
  const mail = cfg.apps.mail;
  if (d.isLoading) return <Empty>Chargement…</Empty>;
  if (!d.data) return <Empty>Le tableau de bord n'a pas pu être lu.</Empty>;
  const x = d.data;
  const maxStage = Math.max(1, ...x.byStage.map((s) => s.amount));
  const maxMonth = Math.max(1, ...x.forecastByMonth.map((m) => m.amount));
  return (
    <>
      <PageHead
        title="Tableau de bord commercial"
        sub={`${x.scope.teamName ? `Équipe ${x.scope.teamName} · ` : ''}mis à jour le ${new Date(x.scope.updatedAt).toLocaleString('fr-FR', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}`}
        actions={
          <Link className="tk-btn" to="/reports">
            Voir les rapports
          </Link>
        }
      />
      <div className="cr-kpis">
        <div className="cr-kpi">
          <span>Pipeline ouvert</span>
          <strong>{eur(x.figures.openPipeline.amount)}</strong>
          <span>{x.figures.openPipeline.count} opportunités</span>
        </div>
        <div className="cr-kpi">
          <span>Prévision pondérée</span>
          <strong>{eur(x.figures.weightedForecast.amount)}</strong>
          <span>jusqu'au {dayFull(x.figures.weightedForecast.until)}</span>
        </div>
        <div className="cr-kpi">
          <span>Gagné ce mois</span>
          <strong>{eur(x.figures.wonThisMonth.amount)}</strong>
          <span>{x.figures.wonThisMonth.count} opportunités</span>
        </div>
        <div className="cr-kpi">
          <span>Relances à faire</span>
          <strong>{x.figures.followUps.toDo}</strong>
          <span>dont {x.figures.followUps.late} en retard</span>
        </div>
      </div>
      <div className="cr-cols">
        <Card
          title="Pipeline par étape"
          id="dash-stage"
          aside={<PipelinePick value={pipelineId} onChange={setPipelineId} />}
        >
          <table className="cr-table">
            <caption className="tk-sr-only">Opportunités ouvertes par étape</caption>
            <thead>
              <tr>
                <th scope="col">Étape</th>
                <th scope="col">Part du montant</th>
                <th scope="col" className="num">
                  Nombre
                </th>
                <th scope="col" className="num">
                  Montant
                </th>
                <th scope="col" className="num">
                  Pondéré
                </th>
              </tr>
            </thead>
            <tbody>
              {x.byStage.map((s) => (
                <tr key={s.stageId}>
                  <th scope="row">
                    {s.name}
                    <br />
                    <small className="cr-label">Probabilité {s.probability} %</small>
                  </th>
                  <td>
                    <div className="cr-bar" role="img" aria-label={`${eur(s.amount)} sur ${eur(maxStage)}`}>
                      <span style={{ width: `${(s.amount / maxStage) * 100}%` }} />
                    </div>
                  </td>
                  <td className="num">{s.count}</td>
                  <td className="num">
                    <strong>{eur(s.amount)}</strong>
                  </td>
                  <td className="num">{eur(s.weighted)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>
            <Badge tone="success">Gagnée</Badge> {x.closedThisMonth.won.count} ce mois,{' '}
            {eur(x.closedThisMonth.won.amount)} · <Badge tone="danger">Perdue</Badge>{' '}
            {x.closedThisMonth.lost.count} ce mois, {eur(x.closedThisMonth.lost.amount)}{' '}
            <Link className="tk-btn" to="/pipeline">
              Ouvrir le pipeline
            </Link>
          </p>
        </Card>
        <Card title="Prévision pondérée par mois" id="dash-forecast">
          <div className="cr-months" role="img" aria-label="Prévision pondérée par mois">
            {x.forecastByMonth.map((m) => (
              <div key={m.month}>
                <strong>{eur(m.weighted)}</strong>
                <div className="col" style={{ height: `${Math.max(4, (m.amount / maxMonth) * 150)}px` }}>
                  <span style={{ height: `${m.amount ? (m.weighted / m.amount) * 100 : 0}%` }} />
                </div>
                <b>{monthLabel(m.month)}</b>
                <small className="cr-label">sur {eur(m.amount)}</small>
              </div>
            ))}
          </div>
          <p className="cr-sub">
            Total prévu, pondéré :{' '}
            <strong>{eur(x.forecastByMonth.reduce((n, m) => n + m.weighted, 0))}</strong>
          </p>
        </Card>
      </div>
      <div className="cr-cols">
        <Card
          title="Relances du jour"
          id="dash-follow"
          aside={<Badge tone="info">{x.followUps.length} à faire</Badge>}
        >
          {x.followUps.length === 0 ? (
            <Empty>Rien à relancer aujourd'hui.</Empty>
          ) : (
            <ul className="cr-rows">
              {x.followUps.map(({ opportunity: o, followUp: f, contactName, phone, email }) => (
                <li key={o.id}>
                  <Badge tone={(f.overdueDays ?? 0) > 0 ? 'danger' : 'warning'}>
                    {(f.overdueDays ?? 0) > 0
                      ? `En retard de ${f.overdueDays} j`
                      : `Aujourd'hui${f.dueTime ? `, ${f.dueTime.replace(':', ' h ')}` : ''}`}
                  </Badge>
                  <div className="grow">
                    <Link to={`/opportunities/${o.id}`}>
                      <strong>{o.name}</strong>
                    </Link>
                    <div className="cr-label">
                      {[o.accountName, contactName, eur(o.amount)].filter(Boolean).join(' · ')}
                      <br />À faire : {f.title ?? 'relancer'}
                    </div>
                  </div>
                  <Avatar name={o.ownerName ?? o.ownerId} />
                  {phone && (
                    <a className="tk-btn" href={`tel:${phone}`}>
                      Appeler
                    </a>
                  )}
                  {email && mail && (
                    <a
                      className="tk-btn"
                      href={`${mail}/compose?to=${encodeURIComponent(email)}&subject=${encodeURIComponent(o.accountName ?? o.name)}`}
                    >
                      Écrire
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
        {x.withoutFollowUp.count > 0 && (
          <Card
            tone="warning"
            title={`${x.withoutFollowUp.count} opportunités sans prochaine action`}
            id="dash-nofollow"
          >
            <p>
              Chaque opportunité doit avoir sa prochaine relance. Total concerné :{' '}
              {eur(x.withoutFollowUp.amount)}.
            </p>
            <ul className="cr-rows">
              {x.withoutFollowUp.items.map((o) => (
                <li key={o.id}>
                  <div className="grow">
                    <Link to={`/opportunities/${o.id}`}>
                      <strong>{o.name}</strong>
                    </Link>
                    <div className="cr-label">
                      {o.accountName} · {o.stageName} · {eur(o.amount)}
                    </div>
                  </div>
                  <Link className="tk-btn" to={`/opportunities/${o.id}`}>
                    Planifier
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>
    </>
  );
}

export function PipelinePick({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const cfg = useGet<{ pipelines: Array<{ id: string; name: string }> }>('/api/config');
  const list = cfg.data?.pipelines ?? [];
  if (list.length < 2) return null;
  return (
    <select aria-label="Pipeline" value={value || list[0].id} onChange={(e) => onChange(e.target.value)}>
      {list.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
}
