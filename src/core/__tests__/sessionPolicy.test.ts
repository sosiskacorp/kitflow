import { describe, expect, it } from 'vitest';
import { SecuritySettingsSchema } from '../domain/schema';
import {
  computeSessionExpiresAt,
  isPermanentSessionError,
  migrateSecuritySettings,
  SESSION_POLICY_VERSION,
  SESSION_TTL_MS,
  shouldAutoLock,
} from '../session/sessionPolicy';

describe('sessionPolicy', () => {
  it('migrates legacy security settings (10 / 15 / 480 min) to persistent v2 once', () => {
    for (const legacyMin of [10, 15, 480]) {
      const res = migrateSecuritySettings({
        autoLockMinutes: legacyMin,
        lockOnHidden: true,
        privacyModeDefault: true,
      });
      expect(res.migrated).toBe(true);
      expect(res.security).toEqual({
        autoLockMinutes: 0,
        lockOnHidden: false,
        privacyModeDefault: true,
        sessionPolicyVersion: SESSION_POLICY_VERSION,
      });
    }
  });

  it('preserves explicit user choice once sessionPolicyVersion >= v2', () => {
    const res = migrateSecuritySettings({
      autoLockMinutes: 30,
      lockOnHidden: true,
      privacyModeDefault: false,
      sessionPolicyVersion: SESSION_POLICY_VERSION,
    });
    expect(res.migrated).toBe(false);
    expect(res.security.autoLockMinutes).toBe(30);
    expect(res.security.lockOnHidden).toBe(true);
  });

  it('computes 30-day rolling TTL when autoLockMinutes is 0', () => {
    const now = 1_700_000_000_000;
    expect(computeSessionExpiresAt(now, 0)).toBe(now + SESSION_TTL_MS);
    expect(computeSessionExpiresAt(now, 30)).toBe(now + 60 * 60_000);
    expect(computeSessionExpiresAt(now, 240)).toBe(now + 240 * 60_000);
  });

  it('never auto-locks when autoLockMinutes is 0 and respects threshold when > 0', () => {
    const now = 1_700_000_000_000;
    const tenDaysMs = 10 * 24 * 60 * 60_000;
    expect(shouldAutoLock(now - tenDaysMs, now, 0)).toBe(false);
    expect(shouldAutoLock(now - 29 * 60_000, now, 30)).toBe(false);
    expect(shouldAutoLock(now - 31 * 60_000, now, 30)).toBe(true);
  });

  it('distinguishes permanent crypto errors from transient IndexedDB errors', () => {
    expect(isPermanentSessionError({ name: 'OperationError', message: '' })).toBe(true);
    expect(isPermanentSessionError({ name: 'DataError', message: '' })).toBe(true);
    expect(isPermanentSessionError(new Error('AAD mismatch'))).toBe(true);
    expect(isPermanentSessionError(new Error('Не удалось расшифровать запись'))).toBe(true);
    expect(isPermanentSessionError(new Error('Неверный пароль'))).toBe(true);

    expect(isPermanentSessionError({ name: 'InvalidStateError', message: 'The database connection is closing.' })).toBe(false);
    expect(isPermanentSessionError({ name: 'AbortError', message: 'Transaction aborted' })).toBe(false);
    expect(isPermanentSessionError({ name: 'QuotaExceededError', message: 'Quota exceeded' })).toBe(false);
    expect(isPermanentSessionError(null)).toBe(false);
  });

  it('accepts autoLockMinutes: 0 in SecuritySettingsSchema', () => {
    const parsed = SecuritySettingsSchema.parse({ autoLockMinutes: 0 });
    expect(parsed.autoLockMinutes).toBe(0);
    expect(parsed.lockOnHidden).toBe(false);
    expect(parsed.privacyModeDefault).toBe(false);
  });
});
