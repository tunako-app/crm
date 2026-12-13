import { useState } from 'react';
import { Card, Empty, eur, PageHead, useConfigCrm, useCrm, useGet } from '../lib';

const pct = (n: number) => `${Math.round(n * 100)} %`;

export function Reports() {
  const crm = useCrm();
  const config = useConfigCrm();
  const [pipelineId, setPipelineId] = useState('');
  const [year, setYear] = useState(String(new Date().getFullYear()));
  const q = `?year=${year}${pipelineId ? `&pipelineId=${pipelineId}` : ''}`;
  const summary = useGet<{
    openPipeline: { amount: number; count: number };
    weightedForecast: { amount: number; months: number };
    wonThisYear: { amount: number; count: number };
    conversionRate: number;
  }>(`/api/reports/summary${q}`);
  const forecast = useGet<{
    months: Array<{ month: string; amount: number; weighted: number }>;
    totalWeighted: number;
  }>(`/api/reports/forecast${q}&months=6`);
  const sales = useGet<{
    items: Array<{ ownerId: string; name: string; wonAmountExclTax: number; wonCount: number }>;
    total: { wonAmountExclTax: number; wonCount: number };
  }>(`/api/reports/sales${q}`);
  const loss = useGet<{ items: Array<{ reason: string; count: number; share: number }>; lostCount: number }>(
    `/api/reports/loss-reasons${q}`,
  );
  const conv = useGet<{
    stages: Array<{ stageId: string; name: string; entered: number; passed: number; rate: number }>;
  }>(`/api/reports/conversion${q}`);
  const pipelines = config.data?.pipelines ?? [];
  const csv = (name: string) =>
    crm.download(`/api/reports/${name}${q}`, `${name}.csv`).catch(() => undefined);
  const s = summary.data;
  return (
    <>
      <PageHead title="Rapports" sub="Prévisions, ventes, conversion et motifs de perte" />
      <div className="cr-filters">
        {pipelines.length > 1 && (
          <label className="cr-field">
            <span>Pipeline</span>
            <select value={pipelineId || pipelines[0].id} onChange={(e) => setPipelineId(e.target.value)}>
              {pipelines.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="cr-field">
          <span>Année</span>
          <input
            className="tk-input"
            inputMode="numeric"
            value={year}
            onChange={(e) => setYear(e.target.value)}
          />
        </label>
      </div>
      {s && (
        <div className="cr-kpis">
          <div className="cr-kpi">
            <span>Pipeline ouvert</span>
            <strong>{eur(s.openPipeline.amount)}</strong>
            <span>{s.openPipeline.count} opportunités</span>
          </div>
          <div className="cr-kpi">
            <span>Prévision pondérée sur {s.weightedForecast.months} mois</span>
            <strong>{eur(s.weightedForecast.amount)}</strong>
          </div>
          <div className="cr-kpi">
            <span>Gagné en {year} (HT)</span>
            <strong>{eur(s.wonThisYear.amount)}</strong>
            <span>{s.wonThisYear.count} opportunités</span>
          </div>
          <div className="cr-kpi">
            <span>Taux de conversion</span>
            <strong>{pct(s.conversionRate)}</strong>
            <span>gagnées sur clôturées</span>
          </div>
        </div>
      )}
      <div className="cr-cols">
        <Card
          title="Prévision pondérée par mois"
          id="r-forecast"
          aside={
            <button type="button" className="tk-btn tk-btn--small" onClick={() => csv('forecast')}>
              Exporter en CSV
            </button>
          }
        >
          {forecast.data ? (
            <table className="cr-table">
              <caption className="tk-sr-only">Prévision par mois</caption>
              <thead>
                <tr>
                  <th scope="col">Mois</th>
                  <th scope="col" className="num">
                    Montant
                  </th>
                  <th scope="col" className="num">
                    Pondéré
                  </th>
                </tr>
              </thead>
              <tbody>
                {forecast.data.months.map((m) => (
                  <tr key={m.month}>
                    <th scope="row">{m.month}</th>
                    <td className="num">{eur(m.amount)}</td>
                    <td className="num">{eur(m.weighted)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">Total pondéré</th>
                  <td />
                  <td className="num">
                    <strong>{eur(forecast.data.totalWeighted)}</strong>
                  </td>
                </tr>
              </tfoot>
            </table>
          ) : (
            <Empty>Chargement…</Empty>
          )}
        </Card>
        <Card
          title="Ventes par commercial (HT)"
          id="r-sales"
          aside={
            <button type="button" className="tk-btn tk-btn--small" onClick={() => csv('sales')}>
              Exporter en CSV
            </button>
          }
        >
          {sales.data && sales.data.items.length === 0 ? (
            <Empty>Aucune vente cette année.</Empty>
          ) : (
            <ul className="cr-rows">
              {sales.data?.items.map((i) => (
                <li key={i.ownerId}>
                  <div className="grow">{i.name}</div>
                  <span>{i.wonCount} gagnées</span>
                  <strong>{eur(i.wonAmountExclTax)}</strong>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      <div className="cr-cols">
        <Card
          title="Conversion par étape"
          id="r-conv"
          aside={
            <button type="button" className="tk-btn tk-btn--small" onClick={() => csv('conversion')}>
              Exporter en CSV
            </button>
          }
        >
          <table className="cr-table">
            <caption className="tk-sr-only">Conversion par étape</caption>
            <thead>
              <tr>
                <th scope="col">Étape</th>
                <th scope="col" className="num">
                  Entrées
                </th>
                <th scope="col" className="num">
                  Passées
                </th>
                <th scope="col" className="num">
                  Taux
                </th>
              </tr>
            </thead>
            <tbody>
              {conv.data?.stages.map((st) => (
                <tr key={st.stageId}>
                  <th scope="row">{st.name}</th>
                  <td className="num">{st.entered}</td>
                  <td className="num">{st.passed}</td>
                  <td className="num">{pct(st.rate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <Card
          title="Motifs de perte"
          id="r-loss"
          aside={
            <button type="button" className="tk-btn tk-btn--small" onClick={() => csv('loss-reasons')}>
              Exporter en CSV
            </button>
          }
        >
          {loss.data && loss.data.items.length === 0 ? (
            <Empty>Aucune perte cette année.</Empty>
          ) : (
            <ul className="cr-rows">
              {loss.data?.items.map((i) => (
                <li key={i.reason}>
                  <div className="grow">{i.reason}</div>
                  <div className="cr-bar" role="img" aria-label={pct(i.share)} style={{ width: 120 }}>
                    <span style={{ width: `${i.share * 100}%` }} />
                  </div>
                  <span>
                    {i.count} ({pct(i.share)})
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}
