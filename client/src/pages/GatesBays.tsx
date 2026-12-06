import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import type { Bay, Gate } from '../lib/api';
import { ErrorBanner, PageHeader, StatusBadge, SuccessBanner } from '../components/ui';

export default function GatesBays() {
  const [gates, setGates] = useState<Gate[]>([]);
  const [bays, setBays] = useState<Bay[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [gateName, setGateName] = useState('');
  const [gateType, setGateType] = useState<'ENTRY' | 'EXIT'>('ENTRY');
  const [bayNumber, setBayNumber] = useState('');
  const [bayLocation, setBayLocation] = useState('');
  const [bayCapacity, setBayCapacity] = useState(1);

  const load = async () => {
    try {
      const [g, b] = await Promise.all([api.get<Gate[]>('/api/gates'), api.get<Bay[]>('/api/bays')]);
      setGates(g);
      setBays(b);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load gates/bays');
    }
  };

  useEffect(() => {
    load();
  }, []);

  const run = async (fn: () => Promise<unknown>, okMessage: string) => {
    setError(null);
    setSuccess(null);
    try {
      await fn();
      setSuccess(okMessage);
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Operation failed');
    }
  };

  const createGate = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api.post('/api/gates', { name: gateName, type: gateType });
      setGateName('');
    }, 'Gate created.');
  };

  const toggleGate = (g: Gate) =>
    run(() => api.put(`/api/gates/${g.id}`, { status: g.status === 'OPEN' ? 'CLOSED' : 'OPEN' }),
      `Gate "${g.name}" ${g.status === 'OPEN' ? 'closed' : 'opened'}.`);

  const deleteGate = (g: Gate) => {
    if (!window.confirm(`Delete gate "${g.name}"?`)) return;
    run(() => api.del(`/api/gates/${g.id}`), 'Gate deleted.');
  };

  const createBay = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api.post('/api/bays', { bayNumber, location: bayLocation, capacity: bayCapacity });
      setBayNumber('');
      setBayLocation('');
    }, 'Bay created.');
  };

  const setBayStatus = (b: Bay, status: Bay['status']) =>
    run(() => api.put(`/api/bays/${b.id}`, { status }), `Bay ${b.bayNumber} set to ${status}.`);

  const deleteBay = (b: Bay) => {
    if (!window.confirm(`Delete bay ${b.bayNumber}?`)) return;
    run(() => api.del(`/api/bays/${b.id}`), 'Bay deleted.');
  };

  return (
    <div>
      <PageHeader title="Gates & Bays" subtitle="Manage factory gates and loading bays" />
      <ErrorBanner message={error} />
      <SuccessBanner message={success} />

      <div className="two-col">
        <section>
          <h2 className="section-title">Gates</h2>
          <form className="card form-inline" onSubmit={createGate}>
            <div className="form-row">
              <label>
                Name
                <input value={gateName} onChange={(e) => setGateName(e.target.value)} placeholder="e.g. West Gate" required />
              </label>
              <label>
                Type
                <select value={gateType} onChange={(e) => setGateType(e.target.value as 'ENTRY' | 'EXIT')}>
                  <option value="ENTRY">ENTRY</option>
                  <option value="EXIT">EXIT</option>
                </select>
              </label>
              <button className="btn btn-primary" type="submit">Add gate</button>
            </div>
          </form>
          <div className="card-grid single">
            {gates.map((g) => (
              <div className="card" key={g.id}>
                <div className="card-row">
                  <strong>{g.name}</strong>
                  <span>
                    <StatusBadge value={g.type} /> <StatusBadge value={g.status} />
                  </span>
                </div>
                <div className="actions">
                  <button className="btn btn-sm" onClick={() => toggleGate(g)}>
                    {g.status === 'OPEN' ? 'Close gate' : 'Open gate'}
                  </button>
                  <button className="btn btn-sm btn-danger" onClick={() => deleteGate(g)}>Delete</button>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section>
          <h2 className="section-title">Loading bays</h2>
          <form className="card form-inline" onSubmit={createBay}>
            <div className="form-row">
              <label>
                Bay number
                <input value={bayNumber} onChange={(e) => setBayNumber(e.target.value)} placeholder="BAY-05" required />
              </label>
              <label>
                Location
                <input value={bayLocation} onChange={(e) => setBayLocation(e.target.value)} placeholder="Warehouse C" required />
              </label>
              <label>
                Capacity
                <input type="number" min={1} value={bayCapacity} onChange={(e) => setBayCapacity(Number(e.target.value))} required />
              </label>
              <button className="btn btn-primary" type="submit">Add bay</button>
            </div>
          </form>
          <div className="card-grid single">
            {bays.map((b) => (
              <div className="card" key={b.id}>
                <div className="card-row">
                  <strong>{b.bayNumber}</strong>
                  <StatusBadge value={b.status} />
                </div>
                <div className="muted">{b.location} · occupancy {b.currentOccupancy}/{b.capacity}</div>
                <div className="actions">
                  {b.status !== 'AVAILABLE' && (
                    <button className="btn btn-sm" onClick={() => setBayStatus(b, 'AVAILABLE')}>Mark available</button>
                  )}
                  {b.status !== 'MAINTENANCE' && (
                    <button className="btn btn-sm" onClick={() => setBayStatus(b, 'MAINTENANCE')}>Maintenance</button>
                  )}
                  <button className="btn btn-sm btn-danger" onClick={() => deleteBay(b)}>Delete</button>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
