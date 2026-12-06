import { NextFunction, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { Role, User } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { forbidden, unauthorized } from '../lib/errors';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}

/**
 * HTTP Basic authentication (as required by the assessment spec).
 * The client sends `Authorization: Basic base64(username:password)` on every
 * request; the password is verified against the bcrypt hash stored in the DB.
 * POST /api/auth/login performs the same verification once so the frontend
 * can confirm credentials and learn the user's role before storing them.
 */
export async function basicAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Basic ')) {
      throw unauthorized('Missing Basic authentication credentials');
    }
    const decoded = Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep < 0) throw unauthorized('Malformed Basic authentication credentials');
    const username = decoded.slice(0, sep);
    const password = decoded.slice(sep + 1);

    const user = await prisma.user.findUnique({ where: { username } });
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      throw unauthorized('Invalid username or password');
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(unauthorized());
    if (!roles.includes(req.user.role)) {
      return next(forbidden(`This action requires role: ${roles.join(' or ')}`));
    }
    next();
  };
}
