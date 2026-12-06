import { z } from 'zod';

/**
 * Plate format (Rule 10): 4–17 characters, letters / digits / hyphens,
 * must contain at least one letter and one digit.
 * Examples: "DHA-1234", "TRK-2024-07", "VAN-009".
 */
export const plateSchema = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase())
  .pipe(
    z
      .string()
      .min(4, 'Plate number must be at least 4 characters')
      .max(17, 'Plate number must be at most 17 characters')
      .regex(/^[A-Z0-9-]+$/, 'Plate number may only contain letters, digits and hyphens')
      .regex(/[A-Z]/, 'Plate number must contain at least one letter')
      .regex(/[0-9]/, 'Plate number must contain at least one digit'),
  );

export const vehicleCreateSchema = z.object({
  plateNumber: plateSchema,
  type: z.string().trim().min(1, 'Vehicle type is required').max(50),
  status: z.enum(['OUTSIDE', 'INSIDE', 'AT_BAY']).optional(),
});

export const vehicleUpdateSchema = z.object({
  plateNumber: plateSchema.optional(),
  type: z.string().trim().min(1).max(50).optional(),
  status: z.enum(['OUTSIDE', 'INSIDE', 'AT_BAY']).optional(),
});

export const gateCreateSchema = z.object({
  name: z.string().trim().min(1, 'Gate name is required').max(100),
  type: z.enum(['ENTRY', 'EXIT']),
  status: z.enum(['OPEN', 'CLOSED']).optional(),
});

export const gateUpdateSchema = gateCreateSchema.partial();

export const bayCreateSchema = z.object({
  bayNumber: z.string().trim().min(1, 'Bay number is required').max(30),
  location: z.string().trim().min(1, 'Location is required').max(100),
  capacity: z.coerce.number().int().min(1, 'Capacity must be at least 1').max(100),
  status: z.enum(['AVAILABLE', 'OCCUPIED', 'MAINTENANCE']).optional(),
});

export const bayUpdateSchema = z.object({
  bayNumber: z.string().trim().min(1).max(30).optional(),
  location: z.string().trim().min(1).max(100).optional(),
  capacity: z.coerce.number().int().min(1).max(100).optional(),
  status: z.enum(['AVAILABLE', 'OCCUPIED', 'MAINTENANCE']).optional(),
});

const idField = (label: string) =>
  z.coerce.number().int().positive(`${label} must be a positive integer`);

export const movementEntrySchema = z.object({
  vehicleId: idField('vehicleId'),
  gateId: idField('gateId'),
});

export const movementExitSchema = z.object({
  vehicleId: idField('vehicleId'),
  gateId: idField('gateId'),
});

export const movementAssignBaySchema = z.object({
  vehicleId: idField('vehicleId'),
  bayId: idField('bayId'),
});

export const movementReleaseBaySchema = z.object({
  vehicleId: idField('vehicleId'),
  bayId: idField('bayId').optional(),
});

export const loginSchema = z.object({
  username: z.string().trim().min(1, 'Username is required'),
  password: z.string().min(1, 'Password is required'),
});
