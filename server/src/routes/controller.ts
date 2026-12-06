import { Router } from 'express';
import { controllerAckSchema } from '../lib/validation';
import { junctionRuntime } from '../services/junctionRuntime';

const router = Router();

/**
 * POST /api/controller/ack — simulate the physical PLC/signal controller.
 *
 * Body: { junction_id?, response, delay_ms? }
 *  - ACK:         the controller confirms the pending signal command now
 *                 (or arms an ACK for the next command if none is pending).
 *  - NACK:        the controller refuses the pending/next command.
 *  - OFFLINE:     the controller stops responding (commands will time out
 *                 → DEGRADED → FAIL_SAFE).
 *  - ONLINE:      the controller comes back.
 *  - DELAYED_ACK: the next ACK is delayed by delay_ms (default 5000),
 *                 demonstrating the ACK-timeout path.
 */
router.post('/ack', async (req, res, next) => {
  try {
    const body = controllerAckSchema.parse(req.body);
    const junctionId =
      body.junction_id ?? body.junctionId ?? (await junctionRuntime.getDefaultJunctionId());
    const state = await junctionRuntime.simulateController(
      junctionId,
      body.response,
      body.delay_ms ?? body.delayMs,
    );
    res.json({
      simulated: body.response,
      junction: { id: junctionId, ...junctionRuntime.buildStateView(state) },
    });
  } catch (err) {
    next(err);
  }
});

export default router;
