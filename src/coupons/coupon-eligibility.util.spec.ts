import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  evaluateCouponEligibilityForUser,
  normalizeEmail,
  normalizePhoneLast10,
  parseAllowedEmails,
  parseAllowedPhones,
} from './coupon-eligibility.util';

describe('coupon-eligibility.util', () => {
  it('normalizes 10-digit Indian phone numbers and emails consistently', () => {
    assert.equal(normalizePhoneLast10('+91 98765-43210'), '9876543210');
    assert.equal(normalizePhoneLast10('09876543210'), '9876543210');
    assert.equal(normalizePhoneLast10('12345'), '');
    assert.equal(normalizeEmail('  Parent@TohayKids.com '), 'parent@tohaykids.com');
    assert.equal(normalizeEmail('invalid-email'), '');
  });

  it('parses comma/newline separated dedicated user phones & emails cleanly', () => {
    assert.deepEqual(
      parseAllowedPhones('+91 9876543210, 9123456789\n09876543210'),
      ['9876543210', '9123456789'],
    );
    assert.deepEqual(
      parseAllowedEmails('Alice@test.com; bob@test.com, alice@test.com'),
      ['alice@test.com', 'bob@test.com'],
    );
  });

  it('evaluates dedicated coupon eligibility accurately', () => {
    const vipCoupon = {
      isUserSpecific: true,
      allowedUserPhones: ['9876543210'],
      allowedUserEmails: ['vip@tohay.in'],
    };

    assert.equal(evaluateCouponEligibilityForUser(vipCoupon, {}).missingIdentity, true);
    assert.equal(
      evaluateCouponEligibilityForUser(vipCoupon, { phone: '+919876543210' }).eligible,
      true,
    );
    assert.equal(
      evaluateCouponEligibilityForUser(vipCoupon, { email: 'VIP@tohay.in' }).eligible,
      true,
    );
    assert.equal(
      evaluateCouponEligibilityForUser(vipCoupon, {
        phone: '9999988888',
        email: 'other@tohay.in',
      }).eligible,
      false,
    );
  });
});
