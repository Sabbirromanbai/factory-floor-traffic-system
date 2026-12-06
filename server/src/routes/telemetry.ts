import { Router } from 'express';
import { telemetryEventSchema } from '../lib/validation';
import { junctionRuntime } from '../services/junctionRuntime';

const router = Router();

/**
 * POST /api/telemetry/events — idempotent telemetry ingestion (brief §3A).
 *
 * - Malformed payloads are rejected with 400 and never reach the engine.
 * - A repeated event_id is acknowledged with 200 { status: "DUPLICATE" }
 *   and is never applied twice.
 * - Out-of-order sequence_no values are handled safely (200, outcome
 *   STALE_SEQUENCE) and queues can never drop below 0 (outcome NOT_QUEUED).
 */
router.post('/events', async (req, res, next) => {
  try {
    const event = telemetryEventSchema.parse(req.body);
    const junctionId = event.junctionId ?? (await junctionRuntime.getDefaultJunctionId());
    const { outcome, state } = await junctionRuntime.applyTelemetry(junctionId, event);
    const status = outcome === 'APPLIED' ? 201 : 200;
    res.status(status).json({
      status: outcome,
      eventId: event.eventId,
      junction: { id: junctionId, ...junctionRuntime.buildStateView(state) },
    });
  } catch (err) {
    next(err);
  }
});

export default router;
