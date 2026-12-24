import type { VaultDocument } from '../domain/schema';
import { mergeVaultDocuments, normalizeVaultDocument } from './mergeVault';

/** Зависимости «слить с облаком перед пушем» — подменяются в тестах. */
export interface MergeBeforePushDeps<E = unknown> {
  /** Читает облачный документ; null — облака ещё нет. */
  pull: () => Promise<{ envelope: E } | null>;
  /** Расшифровывает облачный конверт тем же DEK. */
  decrypt: (envelope: E) => Promise<VaultDocument>;
  /** Текущий локальный документ (снимок на момент старта отправки). */
  currentDoc: VaultDocument;
  /** Возвращает самый свежий локальный документ (если пользователь правил базу во время pull). */
  getCurrentDoc?: () => VaultDocument;
  /** Сохраняет слитую версию локально (не должна запускать новый пуш). */
  onMerged: (merged: VaultDocument) => Promise<void>;
  /** Отправляет в облако уже сохранённую локально (слитую) версию. */
  push: () => Promise<void>;
  /** При полной замене базы (например, импорт книги Excel) пропускает слияние со старой облачной копией. */
  replaceCloud?: boolean;
}

export interface MergeBeforePushResult {
  /** Удалось ли прочитать и слить облачную копию перед отправкой. */
  merged: boolean;
  /** Документ, который в итоге ушёл в облако. */
  doc: VaultDocument;
}

/**
 * Слияние с облачной копией перед отправкой.
 * Если облака нет, расшифровка не удалась или сеть упала — отправляем локальную копию,
 * как раньше: синхронизация не должна блокировать работу.
 */
export async function mergeBeforeCloudPush<E>(
  deps: MergeBeforePushDeps<E>,
): Promise<MergeBeforePushResult> {
  const readLatestLocal = () => (deps.getCurrentDoc ? deps.getCurrentDoc() : deps.currentDoc);
  if (deps.replaceCloud) {
    const localDoc = readLatestLocal();
    await deps.push();
    return { merged: false, doc: localDoc };
  }
  let merged = readLatestLocal();
  let didMerge = false;
  try {
    const remote = await deps.pull();
    if (remote) {
      const remoteDoc = await deps.decrypt(remote.envelope);
      merged = normalizeVaultDocument(mergeVaultDocuments(readLatestLocal(), remoteDoc));
      didMerge = true;
    } else {
      merged = readLatestLocal();
    }
  } catch {
    merged = readLatestLocal();
    didMerge = false;
  }
  if (didMerge) {
    // Если сохранить слияние локально не удалось — не отправляем устаревшую копию,
    // чтобы не потерять чужие правки в облаке; ошибка уходит вызывающему.
    await deps.onMerged(merged);
  }
  await deps.push();
  return { merged: didMerge, doc: merged };
}
