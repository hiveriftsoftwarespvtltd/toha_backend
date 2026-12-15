export interface CouponRestrictionFields {
  isUserSpecific?: boolean;
  allowedUserEmails?: string[];
  allowedUserPhones?: string[];
  assignedUserName?: string;
}

export interface CustomerIdentityInput {
  email?: string | null;
  phone?: string | null;
}

export interface CouponEligibilityResult {
  eligible: boolean;
  missingIdentity?: boolean;
  reason?: string;
}

export function normalizeEmail(email?: string | null): string {
  if (typeof email !== 'string') return '';
  const trimmed = email.trim().toLowerCase();
  return trimmed.includes('@') ? trimmed : '';
}

export function normalizePhoneLast10(phone?: string | null): string {
  if (phone === undefined || phone === null) return '';
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length < 10) return '';
  return digits.slice(-10);
}

function splitMultiValueInput(input: unknown): string[] {
  if (Array.isArray(input)) {
    return input.flatMap((entry) =>
      typeof entry === 'string' || typeof entry === 'number'
        ? String(entry).split(/[\n,;]+/)
        : [],
    );
  }
  if (typeof input === 'string') {
    return input.split(/[\n,;]+/);
  }
  return [];
}

export function parseAllowedEmails(input: unknown): string[] {
  const unique = new Set<string>();
  for (const part of splitMultiValueInput(input)) {
    const normalized = normalizeEmail(part);
    if (normalized) unique.add(normalized);
  }
  return Array.from(unique);
}

export function parseAllowedPhones(input: unknown): string[] {
  const unique = new Set<string>();
  for (const part of splitMultiValueInput(input)) {
    const normalized = normalizePhoneLast10(part);
    if (normalized) unique.add(normalized);
  }
  return Array.from(unique);
}

export function isCouponUserRestricted(coupon: CouponRestrictionFields): boolean {
  const emails = parseAllowedEmails(coupon?.allowedUserEmails);
  const phones = parseAllowedPhones(coupon?.allowedUserPhones);
  return Boolean(coupon?.isUserSpecific) || emails.length > 0 || phones.length > 0;
}

export function evaluateCouponEligibilityForUser(
  coupon: CouponRestrictionFields,
  identity?: CustomerIdentityInput,
): CouponEligibilityResult {
  const allowedEmails = parseAllowedEmails(coupon?.allowedUserEmails);
  const allowedPhones = parseAllowedPhones(coupon?.allowedUserPhones);
  const restricted =
    Boolean(coupon?.isUserSpecific) ||
    allowedEmails.length > 0 ||
    allowedPhones.length > 0;

  if (!restricted) {
    return { eligible: true };
  }

  if (allowedEmails.length === 0 && allowedPhones.length === 0) {
    return {
      eligible: false,
      missingIdentity: false,
      reason:
        'This dedicated coupon does not have an assigned phone number or email configured.',
    };
  }

  const userEmail = normalizeEmail(identity?.email);
  const userPhone = normalizePhoneLast10(identity?.phone);

  if (!userEmail && !userPhone) {
    return {
      eligible: false,
      missingIdentity: true,
      reason:
        'Please enter your registered mobile number or email first to apply this exclusive coupon.',
    };
  }

  const matchesEmail = Boolean(userEmail && allowedEmails.includes(userEmail));
  const matchesPhone = Boolean(userPhone && allowedPhones.includes(userPhone));

  if (matchesEmail || matchesPhone) {
    return { eligible: true };
  }

  return {
    eligible: false,
    missingIdentity: false,
    reason:
      'This exclusive coupon is assigned to another customer and is not valid for your phone/email.',
  };
}
