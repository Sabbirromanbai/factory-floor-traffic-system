import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { Bay, DashboardStats } from '../lib/api';
import { ErrorBanner, PageHeader, StatusBadge } from '../components/ui';

export default function Dashboard() {
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [bays, setBays] = useState<Bay[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const [s, b] = await Promise.all([
        api.get<DashboardStats>('/api/dashboard/stats'),
        api.get<Bay[]>('/api/dashboard/bay-occupancy'),
      ]);
      setStats(s);
      setBays(b);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load dashboard');
    }
  };

  useEffect(() => {
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, []);

  return (
    <div>
      <PageHeader title="Dashboard" subtitle="Live overview of factory traffic and bay occupancy">
        <button className="btn" onClick={load}>Refresh</button>
      </PageHeader>
      <ErrorBanner message={error} />
      {stats && (
        <div className="stat-grid">
          <div className="stat-card">
            <div className="stat-value">{stats.totalVehicles}</div>
            <div className="stat-label">Total vehicles</div>
          </div>
          <div className="stat-card accent">
            <div className="stat-value">{stats.activeVehicles}</div>
            <div className="stat-label">Active vehicles in factory</div>
          </div>
          <div className="stat-card">
            <div className="stat-value">{stats.bayOccupancyRate}%</div>
            <div className="stat-label">
              Bay occupancy rate ({stats.totalOccupancy}/{stats.totalCapacity} slots)
            </div>
          </div>
          <div className="stat-card">
            <div className="stat-value">{stats.totalEntriesToday}</div>
            <div className="stat-label">Entries today</div>
          </div>
          <div className="stat-card">
            <div className="stat-value">{stats.totalExitsToday}</div>
            <div className="stat-label">Exits today</div>
          </div>
        </div>
      )}

      <h2 className="section-title">Bay status overview</h2>
      <div className="card-grid">
        {bays.map((bay) => (
          <div className="card" key={bay.id}>
            <div className="card-row">
              <strong>{bay.bayNumber}</strong>
              <StatusBadge value={bay.status} />
            </div>
            <div className="muted">{bay.location}</div>
            <div className="occupancy-bar">
              <div
                className="occupancy-fill"
                style={{ width: `${bay.occupancyRate ?? 0}%` }}
              />
            </div>
            <div className="muted">
              {bay.currentOccupancy} / {bay.capacity} occupied · {bay.freeSlots} free
            </div>
          </div>
        ))}
        {bays.length === 0 && <p className="muted">No bays configured yet.</p>}
      </div>
    </div>
  );
}
