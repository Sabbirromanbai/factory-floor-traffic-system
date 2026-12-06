import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  DIRECTIONS,
  api,
  type DirectionName,
  type JunctionState,
  type SignalState,
  type VehicleType,
} from '../lib/api';
import { ErrorBanner, PageHeader, StatusBadge, SuccessBanner } from '../components/ui';

/** One signal head: shows the ACTUAL lamp lit; if the controller has not yet
 *  confirmed the desired state, the desired lamp gets a pulsing outline. */
function SignalHead({ actual, desired }: { actual: SignalState; desired: SignalState }) {
  const lamp = (color: SignalState, litClass: string) => (
    <div
      className={`lamp ${actual === color ? litClass : ''} ${
        desired === color && actual !== color ? 'lamp-desired' : ''
      }`}
      title={desired === color && actual !== color ? `desired: ${color}` : undefined}
    />
  );
  return (
    <div className="signal-head">
      {lamp('RED', 'lamp-red-on')}
      {lamp('YELLOW', 'lamp-yellow-on')}
      {lamp('GREEN', 'lamp-green-on')}
    </div>
  );
}

export default function Console() {
  const [junctions, setJunctions] = useState<JunctionState[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [direction, setDirection] = useState<DirectionName>('NORTH');
  const [newName, setNewName] = useState('');
  const seqRef = useRef(Math.floor(Date.now() / 1000));
  const vehicleCounter = useRef(1);

  const selected = junctions.find((j) => j.id === selectedId) ?? junctions[0] ?? null;

  // F2: real-time updates via polling (1s) — no page reload needed.
  const refresh = useCallback(async () => {
    try {
      const list = await api.get<JunctionState[]>('/api/junctions');
      setJunctions(list);
      setOffline(false);
      setSelectedId((prev) => prev ?? (list[0]?.id ?? null));
    } catch {
      setOffline(true); // F7: graceful "backend offline" banner, keep last state
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 1000);
    return () => clearInterval(t);
  }, [refresh]);

  async function act(fn: () => Promise<unknown>, successMsg?: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (successMsg) setNotice(successMsg);
      await refresh();
    } catch (err) {
      // F7: rejected commands surface the server's reason verbatim.
      setError(err instanceof ApiError ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  const nextSeq = () => ++seqRef.current;

  function telemetry(kind: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED', vehicleId: string, vehicleType: VehicleType, dir: DirectionName) {
    return api.post('/api/telemetry/events', {
      event_id: crypto.randomUUID(),
      junction_id: selected?.id,
      vehicle_id: vehicleId,
      vehicle_type: vehicleType,
      direction: dir,
      sequence_no: nextSeq(),
      timestamp: new Date().toISOString(),
      type: kind,
    });
  }

  const arrive = (type: VehicleType) => {
    const prefix = { EMERGENCY: 'AMB', TRUCK: 'TRK', FORKLIFT: 'FRK', EMPLOYEE_VEHICLE: 'EMP' }[type];
    const vehicleId = `${prefix}-${vehicleCounter.current++}`;
    void act(
      () => telemetry('VEHICLE_ARRIVED', vehicleId, type, direction),
      `${vehicleId} (${type}) arrived on ${direction}`,
    );
  };

  const clearOldest = () => {
    const dir = selected?.directions.find((d) => d.direction === direction);
    const oldest = dir?.vehicles[0];
    if (!oldest) {
      setError(`No queued vehicle on ${direction} to clear`);
      return;
    }
    void act(
      () => telemetry('VEHICLE_CLEARED', oldest.vehicleId, oldest.vehicleType, direction),
      `${oldest.vehicleId} cleared from ${direction}`,
    );
  };

  const clearVehicle = (vehicleId: string, vehicleType: VehicleType, dir: DirectionName) =>
    void act(() => telemetry('VEHICLE_CLEARED', vehicleId, vehicleType, dir), `${vehicleId} cleared from ${dir}`);

  const command = (body: unknown, msg: string) =>
    void act(() => api.post(`/api/junctions/${selected?.id}/commands`, body), msg);

  const controller = (response: string, extra?: Record<string, unknown>, msg?: string) =>
    void act(
      () => api.post('/api/controller/ack', { junction_id: selected?.id, response, ...extra }),
      msg ?? `Controller: ${response}`,
    );

  // F4: one click fires 4–5 rapid, mixed events so evaluators can watch
  // race-condition handling (all applied through the per-junction actor).
  const stressTest = () => {
    if (!selected) return;
    const jid = selected.id;
    const mk = (kind: string, vehicleId: string, vehicleType: string, dir: string, seq: number) =>
      api.post('/api/telemetry/events', {
        event_id: crypto.randomUUID(),
        junction_id: jid,
        vehicle_id: vehicleId,
        vehicle_type: vehicleType,
        direction: dir,
        sequence_no: seq,
        timestamp: new Date().toISOString(),
        type: kind,
      }).then(() => `${vehicleId}:${kind}:ok`).catch((e: ApiError) => `${vehicleId}:${kind}:${e.code}`);
    const base = Math.floor(Date.now() / 1000) + 100000;
    void act(async () => {
      const results = await Promise.all([
        mk('VEHICLE_ARRIVED', `STR-T${vehicleCounter.current}`, 'TRUCK', 'NORTH', base + 1),
        mk('VEHICLE_ARRIVED', `STR-A${vehicleCounter.current}`, 'EMERGENCY', 'EAST', base + 2),
        mk('VEHICLE_ARRIVED', `STR-F${vehicleCounter.current}`, 'FORKLIFT', 'SOUTH', base + 3),
        api
          .post(`/api/junctions/${jid}/commands`, { type: 'MANUAL_GREEN_REQUEST', direction: 'WEST' })
          .then(() => 'manual-override:ok')
          .catch((e: ApiError) => `manual-override:${e.code}`),
        mk('VEHICLE_ARRIVED', `STR-E${vehicleCounter.current}`, 'EMPLOYEE_VEHICLE', 'WEST', base + 4),
      ]);
      vehicleCounter.current += 4;
      setNotice(`Stress test fired: ${results.join(' · ')}`);
    });
  };

  const createJunction = () => {
    const name = newName.trim();
    if (!name) return;
    void act(async () => {
      const created = await api.post<JunctionState>('/api/junctions', { name });
      setSelectedId(created.id);
      setNewName('');
    }, `Junction "${name}" created`);
  };

  const dirState = (d: DirectionName) => selected?.directions.find((x) => x.direction === d);

  const arm = (d: DirectionName) => {
    const ds = dirState(d);
    if (!ds || !selected) return null;
    return (
      <div className="junction-arm">
        <div className="arm-head">
          <strong>{d}</strong>
          <span className="muted">{ds.queueCount} queued</span>
        </div>
        <SignalHead actual={ds.actualSignal} desired={ds.desiredSignal} />
        <div className="arm-signals muted">
          actual{selected.actualConfirmed ? '' : ' (last confirmed)'} <StatusBadge value={ds.actualSignal} /> desired <StatusBadge value={ds.desiredSignal} />
        </div>
        <div className="vehicle-chips">
          {ds.vehicles.map((v) => (
            <button
              key={v.vehicleId}
              className={`chip ${v.vehicleType === 'EMERGENCY' ? 'chip-emergency' : ''}`}
              title={`${v.vehicleType} · waiting ${v.waitingSeconds}s — click to clear`}
              disabled={busy}
              onClick={() => clearVehicle(v.vehicleId, v.vehicleType, d)}
            >
              {v.vehicleId} · {v.waitingSeconds}s ×
            </button>
          ))}
          {ds.vehicles.length === 0 && <span className="muted">queue empty</span>}
        </div>
      </div>
    );
  };

  return (
    <div>
      <PageHeader
        title="Operator Console"
        subtitle="Live junction state — desired vs actual signals, queues, mode and controller health (polls every second)"
      >
        {/* F6: junction switching + creation */}
        <label style={{ marginBottom: 0 }}>
          Junction
          <select
            value={selected?.id ?? ''}
            onChange={(e) => setSelectedId(Number(e.target.value))}
            disabled={busy || junctions.length === 0}
          >
            {junctions.map((j) => (
              <option key={j.id} value={j.id}>{j.name}</option>
            ))}
          </select>
        </label>
        <label style={{ marginBottom: 0 }}>
          New junction
          <span style={{ display: 'flex', gap: '0.4rem' }}>
            <input
              placeholder="e.g. Junction B"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              style={{ minWidth: 130 }}
            />
            <button className="btn" onClick={createJunction} disabled={busy || !newName.trim()}>
              Create
            </button>
          </span>
        </label>
      </PageHeader>

      {offline && (
        <div className="alert alert-error">
          Backend is offline — showing the last known state and retrying every second.
        </div>
      )}
      <ErrorBanner message={error} />
      <SuccessBanner message={notice} />
      {selected?.degradedReason && (
        <div className="alert alert-error">
          {selected.mode}: {selected.degradedReason}
        </div>
      )}

      {!selected ? (
        <div className="card">Loading junction state…</div>
      ) : (
        <>
          <div className="stat-grid" style={{ marginBottom: '1.2rem' }}>
            <div className="stat-card">
              <div className="stat-label">Active mode</div>
              <div style={{ marginTop: '0.4rem' }}><StatusBadge value={selected.mode} /></div>
              <div className="stat-label">phase: {selected.phase.replace('_', ' ')}</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Controller</div>
              <div style={{ marginTop: '0.4rem' }}><StatusBadge value={selected.controller.status} /></div>
              <div className="stat-label">
                {selected.controller.pendingCommand
                  ? `command #${selected.controller.pendingCommand.id} awaiting ACK`
                  : 'no command pending'}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Desired vs actual</div>
              <div className="stat-value" style={{ fontSize: '1.3rem' }}>
                {!selected.actualConfirmed ? 'UNCONFIRMED' : selected.inSync ? 'IN SYNC' : 'DIVERGED'}
              </div>
              <div className="stat-label">
                {selected.actualConfirmed
                  ? `last ACK ${selected.controller.lastAckAt ? new Date(selected.controller.lastAckAt).toLocaleTimeString() : '—'}`
                  : 'actual shows the last confirmed state — the controller has not re-confirmed it yet'}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Scheduler scores (NS vs EW)</div>
              <div className="stat-value" style={{ fontSize: '1.3rem' }}>
                {selected.scores.NORTH_SOUTH} vs {selected.scores.EAST_WEST}
              </div>
              <div className="stat-label">green axis: {selected.currentGreenAxis.replace('_', ' ')}</div>
            </div>
          </div>

          <div className="console-grid">
            {/* F1: live intersection */}
            <div className="card">
              <h3>Live intersection — {selected.name}</h3>
              <div className="intersection">
                <div className="arm-slot arm-north">{arm('NORTH')}</div>
                <div className="arm-slot arm-west">{arm('WEST')}</div>
                <div className="junction-center">
                  <StatusBadge value={selected.mode} />
                  <div className="muted" style={{ marginTop: '0.3rem' }}>{selected.phase.replace('_', ' ')}</div>
                </div>
                <div className="arm-slot arm-east">{arm('EAST')}</div>
                <div className="arm-slot arm-south">{arm('SOUTH')}</div>
              </div>
              <p className="muted">
                A pulsing outline on a lamp means that state is <em>desired</em> but the controller
                has not confirmed it yet. Click a vehicle chip to clear that vehicle.
              </p>
            </div>

            {/* F3: simulation panel */}
            <div className="card">
              <h3>Simulation panel</h3>
              <label>
                Direction
                <select value={direction} onChange={(e) => setDirection(e.target.value as DirectionName)} disabled={busy}>
                  {DIRECTIONS.map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </label>

              <div className="stat-label" style={{ marginTop: '0.4rem' }}>Vehicle telemetry</div>
              <div className="actions">
                <button className="btn" disabled={busy} onClick={() => arrive('TRUCK')}>Arrive Truck</button>
                <button className="btn" disabled={busy} onClick={() => arrive('FORKLIFT')}>Arrive Forklift</button>
                <button className="btn" disabled={busy} onClick={() => arrive('EMPLOYEE_VEHICLE')}>Arrive Employee</button>
                <button className="btn btn-danger" disabled={busy} onClick={() => arrive('EMERGENCY')}>Arrive EMERGENCY</button>
                <button className="btn" disabled={busy} onClick={clearOldest}>Clear oldest ({direction})</button>
              </div>

              <div className="stat-label" style={{ marginTop: '1rem' }}>Manual override</div>
              <div className="actions">
                <button
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => command({ type: 'MANUAL_GREEN_REQUEST', direction }, `Manual green requested for ${direction}`)}
                >
                  Manual Green ({direction})
                </button>
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => command({ type: 'RETURN_TO_AUTOMATIC' }, 'Returned to AUTOMATIC')}
                >
                  Return to Automatic
                </button>
              </div>
              {selected.manual && (
                <p className="muted">
                  Manual hold: {selected.manual.axis.replace('_', ' ')} until{' '}
                  {new Date(selected.manual.expiresAt).toLocaleTimeString()}
                </p>
              )}
              {selected.emergency && (
                <p className="muted">
                  Emergency: {selected.emergency.vehicleId} on {selected.emergency.direction}
                </p>
              )}

              <div className="stat-label" style={{ marginTop: '1rem' }}>Controller simulation (PLC)</div>
              <div className="actions">
                <button className="btn" disabled={busy} onClick={() => controller('ACK')}>ACK now</button>
                <button className="btn" disabled={busy} onClick={() => controller('NACK')}>NACK next</button>
                <button className="btn" disabled={busy} onClick={() => controller('DELAYED_ACK', { delay_ms: 5000 })}>Delayed ACK (5s)</button>
                <button className="btn btn-danger" disabled={busy} onClick={() => controller('OFFLINE')}>Go OFFLINE</button>
                <button className="btn" disabled={busy} onClick={() => controller('ONLINE')}>Go ONLINE</button>
              </div>

              <div className="stat-label" style={{ marginTop: '1rem' }}>Race-condition check</div>
              <div className="actions">
                <button className="btn btn-primary" disabled={busy} onClick={stressTest}>
                  ⚡ Concurrent Stress Test (5 rapid events)
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
