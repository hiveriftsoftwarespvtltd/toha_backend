import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { JwtService } from '@nestjs/jwt';
import { Role } from '../common/enums';
import { AuthService } from './auth.service';

describe('AuthService.findOrCreateCustomerFromVerifiedPhone', () => {
  const createAuthService = (initialUsers: Record<string, any>[] = []) => {
    const users: Record<string, any>[] = initialUsers.map((u, idx) => ({
      _id: u._id || `507f1f77bcf86cd79943901${idx + 1}`,
      isActive: true,
      ...u,
      toObject() {
        const clone: Record<string, any> = { ...this };
        delete clone.toObject;
        delete clone.save;
        return clone;
      },
      async save() {
        if (!users.includes(this)) {
          users.push(this);
        }
        return this;
      },
    }));

    function UserModelMock(this: any, doc: Record<string, any>) {
      const created: Record<string, any> = {
        _id: `507f1f77bcf86cd79943909${users.length + 1}`,
        isActive: true,
        ...doc,
        toObject() {
          const clone: Record<string, any> = { ...this };
          delete clone.toObject;
          delete clone.save;
          return clone;
        },
        async save() {
          users.push(this);
          return this;
        },
      };
      return created;
    }

    (UserModelMock as any).findOne = (query: Record<string, any>) => ({
      exec: async () => {
        if (query?.phone instanceof RegExp) {
          return users.find((u) => query.phone.test(String(u.phone || ''))) || null;
        }
        if (query?.email) {
          const target = String(query.email).trim().toLowerCase();
          return users.find((u) => String(u.email || '').trim().toLowerCase() === target) || null;
        }
        return null;
      },
    });

    const jwtService = new JwtService({ secret: 'test-jwt-secret' });
    const configServiceMock: any = { get: () => '' };
    const service = new AuthService(
      UserModelMock as any,
      jwtService,
      configServiceMock,
    );

    return { service, users, jwtService };
  };

  it('creates a CUSTOMER account from Razorpay-verified phone without email and issues a JWT', async () => {
    const { service, users, jwtService } = createAuthService();

    const session = await service.findOrCreateCustomerFromVerifiedPhone({
      phone: '+91 98111-22233',
      name: 'Priya Sharma',
    });

    assert.ok(session);
    assert.equal(session.user.role, Role.CUSTOMER);
    assert.equal(session.user.phone, '+919811122233');
    assert.equal(session.user.email, 'phone.9811122233@phone.tohaykids.local');
    assert.equal(session.user.passwordHash, undefined);
    assert.equal(users.length, 1);

    const decoded: any = jwtService.verify(session.accessToken);
    assert.equal(decoded.userId, String(session.user._id));
    assert.equal(decoded.role, Role.CUSTOMER);
  });

  it('reuses existing CUSTOMER matched by flexible phone format without creating duplicates', async () => {
    const { service, users } = createAuthService([
      {
        _id: '507f1f77bcf86cd799439055',
        name: 'Rohan Parent',
        email: 'rohan@example.com',
        phone: '98111 22244',
        passwordHash: 'hashed',
        role: Role.CUSTOMER,
      },
    ]);

    const session = await service.findOrCreateCustomerFromVerifiedPhone({
      phone: '+919811122244',
    });

    assert.ok(session);
    assert.equal(String(session.user._id), '507f1f77bcf86cd799439055');
    assert.equal(session.user.email, 'rohan@example.com');
    assert.equal(users.length, 1);
  });

  it('NEVER auto-logs in an ADMIN account even if the phone matches', async () => {
    const { service } = createAuthService([
      {
        _id: '507f1f77bcf86cd799439099',
        name: 'Store Admin',
        email: 'admin@tohaykids.com',
        phone: '+919811199999',
        passwordHash: 'adminhash',
        role: Role.ADMIN,
      },
    ]);

    const session = await service.findOrCreateCustomerFromVerifiedPhone({
      phone: '9811199999',
      email: 'admin@tohaykids.com',
    });

    assert.equal(session, null);
  });
});
