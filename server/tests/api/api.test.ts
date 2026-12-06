import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';

vi.mock('../../src/lib/prisma', async () => {
  const m = await import('../helpers/fakePrisma');
  return { prisma: m.fakePrisma.prisma };
});

import { fakePrisma } from '../helpers/fakePrisma';

/**
 * Phases 5 (API) and 8 (frontend contract) of the safety audit: the real
 * Express app is booted on an ephemeral port against the fake Prisma and
 * exercised over HTTP. The simulated controller's ACK delay is pushed to
 * 60s so no simulator timer can fire mid-test and race the assertions.
 */

let server: Server;
let base: string;
let junctionId: number;
let runtime: any;

function telemetryBody(overrides: Record<string, unknown> = {}) {
  return {
    event_id: 'api-evt-1',
    vehicle_id: 'API-V1',
    vehicle_type: 'TRUCK',
    direction: 'EAST',
    sequence_no: 1,
    timestamp: new Date().toISOString(),
    type: 'VEHICLE_ARRIVED',
    ...overrides,
  };
}

async function post(path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

beforeAll(async () => {
  process.env.CONTROLLER_ACK_DELAY_MS = '60000';
  fakePrisma.reset();
  const { default: app } = await import('../../src/app');
  const services = await import('../../src/services/junctionRuntime');
  runtime = services.junctionRuntime;
  await runtime.init();
  server = app.listen(0);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  runtime.stopLoop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('API contract', () => {
  it('health check responds', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('creates a junction (201) and rejects a duplicate name (409)', async () => {
    const created = await post('/api/junctions', { name: 'API Junction' });
    expect(created.status).toBe(201);
    junctionId = created.json.id;
    // State view separates desired and actual signals (frontend contract).
    expect(created.json.desiredSignals).toEqual({
      NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED',
    });
    expect(created.json.actualSignals).toEqual(created.json.desiredSignals);
    const dup = await post('/api/junctions', { name: 'API Junction' });
    expect(dup.status).toBe(409);
  });

  it('rejects an invalid junction payload (400)', async () => {
    const res = await post('/api/junctions', { name: '' });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe('VALIDATION_ERROR');
  });

  it('applies a valid telemetry event (201 APPLIED)', async () => {
    const res = await post('/api/telemetry/events', telemetryBody({ junction_id: junctionId }));
    expect(res.status).toBe(201);
    expect(res.json.status).toBe('APPLIED');
    expect(res.json.junction.directions.find((d: any) => d.direction === 'EAST').queueCount).toBe(1);
  });

  it('a duplicate event_id is acknowledged but never applied twice (200 DUPLICATE)', async () => {
    const res = await post('/api/telemetry/events', telemetryBody({ junction_id: junctionId }));
    expect(res.status).toBe(200);
    expect(res.json.status).toBe('DUPLICATE');
    expect(res.json.junction.directions.find((d: any) => d.direction === 'EAST').queueCount).toBe(1);
  });

  it('rejects malformed telemetry payloads (400) without touching the engine', async () => {
    const missing = telemetryBody({ event_id: 'bad-1' });
    delete (missing as any).vehicle_id;
    expect((await post('/api/telemetry/events', missing)).status).toBe(400);
    const badDirection = telemetryBody({ event_id: 'bad-2', direction: 'NORTH-EAST' });
    expect((await post('/api/telemetry/events', badDirection)).status).toBe(400);
    const badKind = telemetryBody({ event_id: 'bad-3', type: 'VEHICLE_TELEPORTED' });
    expect((await post('/api/telemetry/events', badKind)).status).toBe(400);
    const badSeq = telemetryBody({ event_id: 'bad-4', sequence_no: -1 });
    expect((await post('/api/telemetry/events', badSeq)).status).toBe(400);
  });

  it('stale sequence numbers are handled safely (200 STALE_SEQUENCE)', async () => {
    const res = await post(
      '/api/telemetry/events',
      telemetryBody({ event_id: 'api-evt-stale', vehicle_id: 'API-V2', sequence_no: 1 }),
    );
    expect(res.status).toBe(200);
    expect(res.json.status).toBe('STALE_SEQUENCE');
  });

  it('clearing a vehicle that is not queued is a safe no-op (200 NOT_QUEUED)', async () => {
    const res = await post(
      '/api/telemetry/events',
      telemetryBody({
        event_id: 'api-evt-clear-ghost',
        vehicle_id: 'GHOST',
        sequence_no: 5,
        type: 'VEHICLE_CLEARED',
      }),
    );
    expect(res.status).toBe(200);
    expect(res.json.status).toBe('NOT_QUEUED');
  });

  it('accepts operator intents (202) and rejects raw signal writes (400)', async () => {
    const manual = await post(`/api/junctions/${junctionId}/commands`, {
      type: 'MANUAL_GREEN_REQUEST',
      direction: 'WEST',
    });
    expect(manual.status).toBe(202);
    expect(manual.json.accepted).toBe(true);
    const raw = await post(`/api/junctions/${junctionId}/commands`, {
      type: 'SET_SIGNALS',
      signals: { NORTH: 'GREEN', EAST: 'GREEN' },
    });
    expect(raw.status).toBe(400);
    const back = await post(`/api/junctions/${junctionId}/commands`, {
      type: 'RETURN_TO_AUTOMATIC',
    });
    expect(back.status).toBe(202);
  });

  it('commands for a missing junction return 404', async () => {
    const res = await post('/api/junctions/9999/commands', { type: 'RETURN_TO_AUTOMATIC' });
    expect(res.status).toBe(404);
    const get = await fetch(`${base}/api/junctions/9999`);
    expect(get.status).toBe(404);
  });

  it('controller fault simulation endpoints respond and expose OFFLINE in the state view', async () => {
    const offline = await post('/api/controller/ack', {
      junction_id: junctionId,
      response: 'OFFLINE',
    });
    expect(offline.status).toBe(200);
    expect(offline.json.junction.controller.status).toBe('OFFLINE');
    const online = await post('/api/controller/ack', {
      junction_id: junctionId,
      response: 'ONLINE',
    });
    expect(online.status).toBe(200);
    expect(online.json.junction.controller.status).toBe('ONLINE');
  });

  it('history returns audit entries and honours filters', async () => {
    const all = await fetch(`${base}/api/junctions/${junctionId}/history?limit=500`);
    expect(all.status).toBe(200);
    const allJson = await all.json();
    expect(allJson.total).toBeGreaterThan(0);
    const filtered = await fetch(
      `${base}/api/junctions/${junctionId}/history?eventType=TELEMETRY_ARRIVED&direction=EAST`,
    );
    const filteredJson = await filtered.json();
    expect(filteredJson.total).toBeGreaterThan(0);
    expect(
      filteredJson.entries.every(
        (e: any) => e.eventType === 'TELEMETRY_ARRIVED' && e.direction === 'EAST',
      ),
    ).toBe(true);
    const missing = await fetch(`${base}/api/junctions/9999/history`);
    expect(missing.status).toBe(404);
  });

  it('unknown routes return the standard 404 error shape', async () => {
    const res = await fetch(`${base}/api/nope`);
    expect(res.status).toBe(404);
    const json = await res.json();
    expect(json.error.code).toBe('NOT_FOUND');
  });
});
