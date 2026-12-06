import type { ReactNode } from 'react';
import { NavLink, Outlet } from 'react-router-dom';

export function Layout() {
  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `nav-link${isActive ? ' active' : ''}`;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">JX</div>
          <div>
            <div className="brand-name">Junction Control</div>
            <div className="brand-sub">Factory Traffic Interlock · V3</div>
          </div>
        </div>
        <nav>
          <NavLink to="/" end className={linkClass}>Operator Console</NavLink>
          <NavLink to="/history" className={linkClass}>Audit History</NavLink>
        </nav>
        <div className="sidebar-footer">
          <div className="muted" style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
            Industrial IoT assessment — signal state machine, telemetry,
            scheduling and controller simulation.
          </div>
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
    GREEN: 'badge-green',
    YELLOW: 'badge-amber',
    RED: 'badge-red',
    AUTOMATIC: 'badge-green',
    MANUAL: 'badge-blue',
    EMERGENCY: 'badge-red',
    DEGRADED: 'badge-amber',
    FAIL_SAFE: 'badge-red',
    ONLINE: 'badge-green',
    OFFLINE: 'badge-red',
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
