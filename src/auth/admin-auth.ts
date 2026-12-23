import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isEmail } from 'class-validator';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Role } from '../common/enums';

export function jwtSecret(config: ConfigService): string {
  const secret = config.get<string>('JWT_ACCESS_SECRET') || config.get<string>('JWT_SECRET');
  if (!secret?.trim()) throw new Error('Set JWT_ACCESS_SECRET or JWT_SECRET');
  return secret;
}

function credentials(config: ConfigService) {
  const email = config.get<string>('ADMIN_EMAIL')?.trim().toLowerCase();
  const password = config.get<string>('ADMIN_PASSWORD');
  if (!email || !isEmail(email) || !password?.trim()) {
    throw new UnauthorizedException('Invalid admin credentials');
  }
  return { email, password };
}

function adminSession(config: ConfigService, email: string, password: string) {
  // Bind admin tokens to the current configuration without embedding either credential.
  const sessionId = createHmac('sha256', jwtSecret(config))
    .update(JSON.stringify(['admin-session', email, password]))
    .digest('hex');
  const user = { _id: 'env-admin', name: 'Admin', email, role: Role.ADMIN, isActive: true };
  return { user, sessionId };
}

export type AdminProfile = ReturnType<typeof adminSession>['user'];

export function authenticateAdmin(config: ConfigService, email: string, password: string) {
  const expected = credentials(config);
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const matches = timingSafeEqual(digest(password), digest(expected.password));
  if (!matches || email.trim().toLowerCase() !== expected.email) {
    throw new UnauthorizedException('Invalid admin credentials');
  }
  return adminSession(config, expected.email, expected.password);
}

export function validateAdminSession(config: ConfigService, sessionId: string) {
  const { email, password } = credentials(config);
  const session = adminSession(config, email, password);
  if (sessionId !== session.sessionId) throw new UnauthorizedException();
  return session.user;
}
