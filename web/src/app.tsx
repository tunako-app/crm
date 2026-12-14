import { AppMark, type CreateAction, TunakoBar } from '@tunako/react';
import { useState } from 'react';
import {
  BrowserRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from 'react-router';
import { useConfigCrm } from './lib';
import { AccountPage, Accounts } from './pages/accounts';
import { Admin } from './pages/admin';
import { ContactPage, Contacts } from './pages/contacts';
import { Dashboard } from './pages/dashboard';
import { NewAccount, NewContact, NewLead, NewOpportunity } from './pages/forms';
import { Import } from './pages/import';
import { Leads } from './pages/leads';
import { OpportunityPage } from './pages/opportunity';
import { Pipeline } from './pages/pipeline';
import { Reports } from './pages/reports';

const TABS = [
  { to: '/', label: 'Tableau de bord', match: (p: string) => p === '/' },
  { to: '/pipeline', label: 'Pipeline', match: (p: string) => p.startsWith('/pipeline') },
  { to: '/opportunities', label: 'Opportunités', match: (p: string) => p.startsWith('/opportunities') },
  {
    to: '/accounts',
    label: 'Comptes',
    match: (p: string) => p.startsWith('/accounts') || p.startsWith('/contacts'),
  },
  { to: '/leads', label: 'Leads', match: (p: string) => p.startsWith('/leads') },
  { to: '/reports', label: 'Rapports', match: (p: string) => p.startsWith('/reports') },
  {
    to: '/admin',
    label: 'Administration',
    match: (p: string) => p.startsWith('/admin') || p.startsWith('/import'),
    manager: true,
  },
];

type Making = null | 'opportunity' | 'account' | 'contact' | 'lead';

function Header({ onNew, manager }: { onNew: () => void; manager: boolean }) {
  const { pathname } = useLocation();
  return (
    <div className="cr-appbar">
      <Link to="/" className="cr-appbar__name">
        <AppMark app="crm" size={28} />
        CRM
      </Link>
      <nav aria-label="CRM">
        {TABS.filter((t) => !t.manager || manager).map((t) => (
          <Link key={t.to} to={t.to} aria-current={t.match(pathname) ? 'page' : undefined}>
            {t.label}
          </Link>
        ))}
      </nav>
      <button type="button" className="tk-btn tk-btn--primary" onClick={onNew}>
        + Nouvelle opportunité
      </button>
    </div>
  );
}

/** `/r/<urn>` is where the cards of this app point: forward to the page of the record. */
function Reference() {
  const { '*': rest } = useParams();
  const parts = (rest ?? '').split(':');
  const type = parts[4];
  const id = parts.slice(5).join(':');
  if (type === 'account') return <Navigate to={`/accounts/${id}`} replace />;
  if (type === 'contact') return <Navigate to={`/contacts/${id}`} replace />;
  if (type === 'opportunity') return <Navigate to={`/opportunities/${id}`} replace />;
  if (type === 'lead') return <Navigate to="/leads" replace />;
  return <Navigate to="/" replace />;
}

const PATHS = { profile: '/account/profile' };

function Shell() {
  const nav = useNavigate();
  const [making, setMaking] = useState<Making>(null);
  const config = useConfigCrm();
  const role = config.data?.role ?? 'none';
  const manager = role === 'manager' || role === 'admin';
  const create: CreateAction[] = [
    { app: 'crm', label: 'Opportunité', onSelect: () => setMaking('opportunity') },
    { app: 'crm', label: 'Compte', onSelect: () => setMaking('account') },
    { app: 'crm', label: 'Contact', onSelect: () => setMaking('contact') },
    { app: 'crm', label: 'Lead', onSelect: () => setMaking('lead') },
  ];
  const done = (to?: string) => {
    setMaking(null);
    if (to) nav(to);
  };
  return (
    <div className="tk-page cr-shell">
      <TunakoBar create={create} paths={PATHS} />
      <Header onNew={() => setMaking('opportunity')} manager={manager} />
      <main className="cr-main" id="main">
        {config.data && role === 'none' ? (
          <p className="cr-empty">
            Vous n'avez pas de rôle dans le CRM. Demandez à un administrateur de donner un rôle à votre
            équipe.
          </p>
        ) : (
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/pipeline" element={<Pipeline mode="board" />} />
            <Route path="/opportunities" element={<Pipeline mode="list" />} />
            <Route path="/opportunities/:id" element={<OpportunityPage />} />
            <Route path="/accounts" element={<Accounts />} />
            <Route path="/accounts/:id" element={<AccountPage />} />
            <Route path="/contacts" element={<Contacts />} />
            <Route path="/contacts/:id" element={<ContactPage />} />
            <Route path="/leads" element={<Leads />} />
            <Route path="/reports" element={<Reports />} />
            <Route path="/import" element={<Import />} />
            <Route path="/admin" element={<Admin />} />
            <Route path="/admin/:section" element={<Admin />} />
            <Route path="/r/*" element={<Reference />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        )}
      </main>
      {making === 'opportunity' && (
        <NewOpportunity onClose={() => setMaking(null)} onDone={(id) => done(`/opportunities/${id}`)} />
      )}
      {making === 'account' && (
        <NewAccount onClose={() => setMaking(null)} onDone={(id) => done(`/accounts/${id}`)} />
      )}
      {making === 'contact' && (
        <NewContact onClose={() => setMaking(null)} onDone={(id) => done(`/contacts/${id}`)} />
      )}
      {making === 'lead' && <NewLead onClose={() => setMaking(null)} onDone={() => done('/leads')} />}
    </div>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <Shell />
    </BrowserRouter>
  );
}
