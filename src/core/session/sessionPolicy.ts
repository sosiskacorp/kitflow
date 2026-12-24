import type { SecuritySettings } from '../domain/schema';

/** Длительность скользящей сессии при отключённой автоблокировке (30 дней). */
export const SESSION_TTL_DAYS = 30;
export const SESSION_TTL_MS = SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;

/**
 * Версия политики сессии.
 * v2 однократно переводит старые базы (где по умолчанию было 10/15/480 мин)
 * в режим «не выходить автоматически», сохраняя последующий ручной выбор пользователя.
 */
export const SESSION_POLICY_VERSION = 2;

export const AUTO_LOCK_OPTIONS = [
  { value: 0, label: 'Не выходить автоматически (сессия 30 дней)' },
  { value: 30, label: 'Через 30 минут' },
  { value: 60, label: 'Через 1 час' },
  { value: 240, label: 'Через 4 часа' },
  { value: 480, label: 'Через 8 часов' },
  { value: 1440, label: 'Через 24 часа' },
] as const;

/**
 * Однократная миграция устаревших настроек автоблокировки на политику v2.
 * После выставления sessionPolicyVersion === 2 любые ручные настройки сохраняются.
 */
export function migrateSecuritySettings(security: SecuritySettings): {
  security: SecuritySettings;
  migrated: boolean;
} {
  if ((security.sessionPolicyVersion ?? 1) >= SESSION_POLICY_VERSION) {
    return { security, migrated: false };
  }
  return {
    security: {
      ...security,
      autoLockMinutes: 0,
      lockOnHidden: false,
      sessionPolicyVersion: SESSION_POLICY_VERSION,
    },
    migrated: true,
  };
}

/** Время истечения сессии в IndexedDB (мс от эпохи). */
export function computeSessionExpiresAt(nowMs: number, autoLockMinutes: number): number {
  if (!Number.isFinite(autoLockMinutes) || autoLockMinutes <= 0) {
    return nowMs + SESSION_TTL_MS;
  }
  return nowMs + Math.max(autoLockMinutes, 60) * 60_000;
}

/** Нужно ли автоматически завершить сессию из-за бездействия. */
export function shouldAutoLock(
  lastActivityMs: number,
  nowMs: number,
  autoLockMinutes: number,
): boolean {
  if (!Number.isFinite(autoLockMinutes) || autoLockMinutes <= 0) {
    return false;
  }
  return nowMs - lastActivityMs > autoLockMinutes * 60_000;
}

/**
 * true только для постоянных криптографических ошибок (неподходящий ключ / повреждённый шифротекст).
 * Временные ошибки IndexedDB (закрывающееся соединение после сна и т. п.) возвращают false,
 * чтобы приложение не удаляло рабочую сессию зря.
 */
export function isPermanentSessionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name: unknown }).name) : '';
  const message = 'message' in err ? String((err as { message: unknown }).message) : '';
  if (name === 'OperationError' || name === 'DataError') return true;
  return (
    message.includes('AAD mismatch') ||
    message.includes('Не удалось расшифровать') ||
    message.includes('Неверный пароль')
  );
}
