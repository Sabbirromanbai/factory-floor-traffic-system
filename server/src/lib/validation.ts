import { z } from 'zod';

/**
 * Request validation for the V3 junction API.
 * Anything that fails these schemas is a malformed payload → HTTP 400,
 * and (for telemetry) is never applied to the state machine.
 */

export const directionSchema = z.enum(['NORTH', 'SOUTH', 'EAST', 'WEST']);
export const vehicleTypeSchema = z.enum([
  'EMERGENCY',
  'TRUCK',
  'FORKLIFT',
  'EMPLOYEE_VEHICLE',
]);
export const telemetryKindSchema = z.enum(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED']);

/**
 * POST /api/telemetry/events
 *
 * The brief lists the event fields (event_id, vehicle_id, vehicle_type,
 * sequence_no, timestamp) and the two event kinds. The event kind is
 * accepted under either `type` or `event_type` (the brief does not name
 * the field — see README "Assumptions"). `direction` is required because a
 * vehicle can only join a queue on a direction; `junction_id` is optional
 * and defaults to the first junction (Junction A in a fresh install).
 */
export const telemetryEventSchema = z
  .object({
    event_id: z.string().trim().min(1, 'event_id is required'),
    junction_id: z.coerce.number().int().positive().optional(),
    vehicle_id: z.string().trim().min(1, 'vehicle_id is required'),
    vehicle_type: vehicleTypeSchema,
    direction: directionSchema,
    sequence_no: z.coerce
      .number()
      .int('sequence_no must be an integer')
      .min(0, 'sequence_no must be ≥ 0'),
    timestamp: z.union([z.string().min(1), z.number()]),
    type: telemetryKindSchema.optional(),
    event_type: telemetryKindSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.type && !data.event_type) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['type'],
        message: 'Event kind is required: send "type" (or "event_type") as VEHICLE_ARRIVED or VEHICLE_CLEARED',
      });
    }
    const ts =
      typeof data.timestamp === 'number'
        ? new Date(data.timestamp)
        : new Date(data.timestamp);
    if (Number.isNaN(ts.getTime())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['timestamp'],
        message: 'timestamp must be a valid ISO-8601 string or epoch milliseconds',
      });
    }
  })
  .transform((data) => ({
    eventId: data.event_id,
    junctionId: data.junction_id,
    vehicleId: data.vehicle_id,
    vehicleType: data.vehicle_type,
    direction: data.direction,
    sequenceNo: data.sequence_no,
    kind: (data.type ?? data.event_type)!,
    eventTimestamp:
      typeof data.timestamp === 'number'
        ? new Date(data.timestamp)
        : new Date(data.timestamp),
  }));

/** POST /api/junctions */
export const junctionCreateSchema = z.object({
  name: z.string().trim().min(1, 'name is required').max(100),
});

/** POST /api/junctions/:id/commands — intents only, never raw signal states. */
export const commandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('MANUAL_GREEN_REQUEST'),
    direction: directionSchema,
  }),
  z.object({ type: z.literal('RETURN_TO_AUTOMATIC') }),
]);

/** POST /api/controller/ack — simulate the physical controller's behaviour. */
export const controllerAckSchema = z.object({
  junction_id: z.coerce.number().int().positive().optional(),
  junctionId: z.coerce.number().int().positive().optional(),
  response: z.enum(['ACK', 'NACK', 'OFFLINE', 'ONLINE', 'DELAYED_ACK']),
  delay_ms: z.coerce.number().int().min(0).max(120_000).optional(),
  delayMs: z.coerce.number().int().min(0).max(120_000).optional(),
});

/** GET /api/junctions/:id/history query filters. */
export const historyQuerySchema = z.object({
  eventType: z.string().trim().min(1).optional(),
  direction: directionSchema.optional(),
  mode: z
    .enum(['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED', 'FAIL_SAFE'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
