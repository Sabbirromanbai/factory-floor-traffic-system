import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { prisma } from '../lib/prisma';
import { loginSchema } from '../lib/validation';
import { unauthorized } from '../lib/errors';

const router = Router();

/**
 * POST /api/auth/login
 * Verifies Basic-auth credentials once so the frontend can log the user in
 * and learn their role. Subsequent API calls carry the same credentials in
 * the Authorization: Basic header (verified per-request by middleware).
 */
router.post('/login', async (req, res, next) => {
  try {
    const { username, password } = loginSchema.parse(req.body);
    const user = await prisma.user.findUnique({ where: { username } });
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      throw unauthorized('Invalid username or password');
    }
    res.json({
      user: { id: user.id, username: user.username, role: user.role },
      authScheme: 'Basic',
    });
  } catch (err) {
    next(err);
  }
});

export default router;
