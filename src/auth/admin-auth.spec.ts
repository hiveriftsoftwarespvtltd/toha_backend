import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Role } from '../common/enums';
import { AuthService } from './auth.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { jwtSecret } from './admin-auth';

function fixture() {
  const login = { email: randomUUID() + '@example.test', password: randomUUID() };
  const env: Record<string, string> = {
    ADMIN_EMAIL: login.email,
    ADMIN_PASSWORD: login.password,
    JWT_SECRET: randomUUID(),
  };
  const config = { get: (key: string) => env[key] } as ConfigService;
  const jwt = new JwtService({ secret: jwtSecret(config) });
  const users = {} as any; // Admin auth must work without any database calls.
  const auth = new AuthService(users, jwt, config);
  const strategy = new JwtStrategy(config, users);
  return { auth, strategy, env, jwt, login, users, config };
}

describe('Environment-only admin login', () => {
  it('accepts the configured account and keeps credentials out of tokens', async () => {
    const { auth, strategy, jwt, login } = fixture();
    const result = await auth.adminLogin({ ...login, email: login.email.toUpperCase() });
    const payload = jwt.verify(result.accessToken);
    assert.equal(payload.exp - payload.iat, 8 * 60 * 60);
    assert.equal(JSON.stringify(payload).includes(login.email), false);
    assert.equal(JSON.stringify(payload).includes(login.password), false);
    assert.equal(JSON.stringify(result).includes(login.password), false);
    assert.equal(result.user.role, Role.ADMIN);
    assert.equal(result.user.email, login.email);
    assert.deepEqual(auth.sanitizeUser(await strategy.validate(payload)), result.user);
  });

  it('rejects mismatches and missing or invalid configuration', async () => {
    const { auth, env, login } = fixture();
    await assert.rejects(auth.adminLogin({ ...login, password: login.password + ' ' }), UnauthorizedException);
    await assert.rejects(auth.adminLogin({ ...login, email: 'x' + login.email }), UnauthorizedException);
    for (const key of ['ADMIN_EMAIL', 'ADMIN_PASSWORD']) {
      const original = env[key];
      delete env[key];
      await assert.rejects(auth.adminLogin(login), UnauthorizedException);
      env[key] = '  ';
      await assert.rejects(auth.adminLogin(login), UnauthorizedException);
      env[key] = original;
    }
    env.ADMIN_EMAIL = randomUUID();
    await assert.rejects(auth.adminLogin(login), UnauthorizedException);
  });

  it('invalidates old sessions on either credential change or removal', async () => {
    const { auth, strategy, env, jwt, login } = fixture();
    const payload = jwt.verify((await auth.adminLogin(login)).accessToken);
    env.ADMIN_EMAIL = 'x' + login.email;
    await assert.rejects(strategy.validate(payload), UnauthorizedException);
    env.ADMIN_EMAIL = login.email;
    env.ADMIN_PASSWORD = randomUUID();
    await assert.rejects(strategy.validate(payload), UnauthorizedException);
    delete env.ADMIN_PASSWORD;
    await assert.rejects(strategy.validate(payload), UnauthorizedException);
  });

  it('blocks legacy database admins through both auth flows and preserves customers', async () => {
    const { auth, strategy, users, login } = fixture();
    const record = { isActive: true, role: Role.ADMIN };
    users.findOne = users.findById = () => ({ exec: async () => record });
    const userId = randomUUID();
    await assert.rejects(auth.login(login), UnauthorizedException);
    await assert.rejects(strategy.validate({ role: Role.ADMIN, userId }), UnauthorizedException);
    await assert.rejects(strategy.validate({ role: Role.CUSTOMER, userId }), UnauthorizedException);
    record.role = Role.CUSTOMER;
    assert.equal(await strategy.validate({ role: Role.CUSTOMER, userId }), record);
  });

  it('has no default signing key', () => {
    const { env, config } = fixture();
    delete env.JWT_SECRET;
    assert.throws(() => jwtSecret(config));
    env.JWT_ACCESS_SECRET = randomUUID();
    assert.equal(jwtSecret(config), env.JWT_ACCESS_SECRET);
  });
});
