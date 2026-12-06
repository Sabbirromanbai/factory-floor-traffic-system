import type { ReactNode } from 'react';
import { NavLink, Navigate, Outlet, useNavigate } from 'react-router-dom';
import { clearSession, loadSession } from '../lib/api';

export function RequireAuth() {
  if (!loadSession()) return <Navigate to="/login" replace />;
  return <Outlet />;
}

export function Layout() {
  const navigate = useNavigate();
  const session = loadSession();

  const logout = () => {
    clearSession();
    navigate('/login');
  };

  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `nav-link${isActive ? ' active' : ''}`;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">FF</div>
          <div>
            <div className="brand-name">FactoryFlow</div>
            <div className="brand-sub">Traffic & Bay Interlock</div>
          </div>
        </div>
        <nav>
          <NavLink to="/" end className={linkClass}>Dashboard</NavLink>
          <NavLink to="/vehicles" className={linkClass}>Vehicles</NavLink>
          <NavLink to="/gates-bays" className={linkClass}>Gates & Bays</NavLink>
          <NavLink to="/traffic" className={linkClass}>Traffic Control</NavLink>
          <NavLink to="/history" className={linkClass}>Movement History</NavLink>
          <NavLink to="/audit" className={linkClass}>Audit Logs</NavLink>
        </nav>
        <div className="sidebar-footer">
          {session && (
            <div className="user-chip">
              <div className="user-name">{session.user.username}</div>
              <span className={`badge ${session.user.role === 'ADMIN' ? 'badge-purple' : 'badge-blue'}`}>
                {session.user.role}
              </span>
            </div>
          )}
          <button className="btn btn-ghost w-full" onClick={logout}>Log out</button>
        </div>
      </aside>
      <main className="main">
        <Outlet />
      </main>
    </div>
  );
}

export function PageHeader({ title, subtitle, children }: { title: string; subtitle?: string; children?: ReactNode }) {
  return (
    <div className="page-header">
      <div>
        <h1>{title}</h1>
        {subtitle && <p className="muted">{subtitle}</p>}
      </div>
      <div className="page-actions">{children}</div>
    </div>
  );
}

export function StatusBadge({ value }: { value: string }) {
  const map: Record<string, string> = {
    OPEN: 'badge-green',
    CLOSED: 'badge-red',
    AVAILABLE: 'badge-green',
    OCCUPIED: 'badge-amber',
    MAINTENANCE: 'badge-red',
    OUTSIDE: 'badge-gray',
    INSIDE: 'badge-blue',
    AT_BAY: 'badge-purple',
    IN_PROGRESS: 'badge-blue',
    COMPLETED: 'badge-green',
    REJECTED: 'badge-red',
    PENDING: 'badge-amber',
    ENTRY: 'badge-blue',
    EXIT: 'badge-gray',
    IN: 'badge-blue',
    OUT: 'badge-gray',
  };
  return <span className={`badge ${map[value] ?? 'badge-gray'}`}>{value.replace('_', ' ')}</span>;
}

export function ErrorBanner({ message }: { message: string | null }) {
  if (!message) return null;
  return <div className="alert alert-error">{message}</div>;
}

export function SuccessBanner({ message }: { message: string | null }) {
  if (!message) return null;
  return <div className="alert alert-success">{message}</div>;
}

export function fmtTime(value: string | null | undefined): string {
  if (!value) return '—';
  return new Date(value).toLocaleString();
}
