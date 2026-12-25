import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Calculator,
  ClipboardList,
  Cloud,
  Eye,
  EyeOff,
  FileUp,
  History,
  LayoutDashboard,
  ListChecks,
  Lock,
  Mail,
  Menu,
  Moon,
  RefreshCw,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import { VaultGate } from './components/VaultGate';
import { isActiveForOrder } from './core/domain/schema';
import { CLOUD_VAULT_LIMIT_BYTES } from './core/sync/firebaseSync';
import { measureVaultSize, vaultLimitLevel } from './core/sync/vaultSize';
import { useVaultStore } from './hooks/useVaultStore';
import { CatalogView } from './views/CatalogView';
import { CheckView } from './views/CheckView';
import { DashboardView } from './views/DashboardView';
import { ImportView } from './views/ImportView';
import { JournalView } from './views/JournalView';
import { LimitSpecView } from './views/LimitSpecView';
import { OrdersLettersView } from './views/OrdersLettersView';
import { RequestsView } from './views/RequestsView';
import { SettingsView } from './views/SettingsView';
import { APP_VERSION } from './utils/version';

type TabId =
  | 'dashboard'
  | 'requests'
  | 'import'
  | 'letters'
  | 'limits'
  | 'catalog'
  | 'journal'
  | 'check'
  | 'settings';

const NAV_ITEMS: { id: TabId; label: string; short: string; icon: React.ComponentType<{ size?: number }> }[] = [
  { id: 'requests', label: 'Заявки', short: 'Заявки', icon: ClipboardList },
  { id: 'import', label: 'Импорт PDF / Excel', short: 'Импорт', icon: FileUp },
  { id: 'letters', label: 'Заказ и письма', short: 'Письма', icon: Mail },
  { id: 'limits', label: 'Лимит и спец.', short: 'Лимит', icon: Calculator },
  { id: 'catalog', label: 'Справочник', short: 'Справ.', icon: BookOpen },
  { id: 'journal', label: 'Журнал', short: 'Журнал', icon: History },
  { id: 'check', label: 'Проверка таблицы', short: 'Проверка', icon: ListChecks },
  { id: 'dashboard', label: 'Обзор', short: 'Обзор', icon: LayoutDashboard },
  { id: 'settings', label: 'Настройки', short: 'Настр.', icon: Settings },
];

const PRIMARY_MOBILE_TABS: TabId[] = ['requests', 'import', 'journal', 'dashboard'];
const MORE_TABS: TabId[] = ['letters', 'limits', 'catalog', 'check', 'settings'];

export function App() {
  const vault = useVaultStore();
  const [tab, setTab] = useState<TabId>('requests');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [dark, setDark] = useState(
    () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches,
  );

  const selectTab = (next: TabId) => {
    setTab(next);
    setMobileMenuOpen(false);
  };

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  }, [dark]);

  useEffect(() => {
    if (vault.state !== 'ready') {
      setTab('requests');
      setMobileMenuOpen(false);
    }
  }, [vault.state]);

  // Global hotkeys (Alt+L lock, Alt+H privacy, Alt+I import, Escape closes mobile menu)
  useEffect(() => {
    if (vault.state !== 'ready') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && mobileMenuOpen) {
        setMobileMenuOpen(false);
        return;
      }
      if (!e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'l') {
        e.preventDefault();
        vault.lockVault();
      } else if (k === 'h') {
        e.preventDefault();
        vault.setPrivacyMode((p) => !p);
      } else if (k === 'i') {
        e.preventDefault();
        selectTab('import');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [vault, mobileMenuOpen]);

  // Предупреждение о заполнении облачной копии — видно на любой вкладке, если облако настроено
  const cloudBytes = vault.cloudVaultBytes;
  const cloudLimitKb = Math.round(CLOUD_VAULT_LIMIT_BYTES / 1024);
  const cloudLevel = cloudBytes === null ? 'ok' : vaultLimitLevel(cloudBytes);
  const showCloudBanner =
    vault.state === 'ready' &&
    Boolean(vault.doc && vault.cloudConfig && vault.cloudUser) &&
    cloudBytes !== null &&
    cloudLevel !== 'ok';
  const cloudPct =
    cloudBytes === null
      ? 0
      : Math.min(100, Math.floor((cloudBytes / CLOUD_VAULT_LIMIT_BYTES) * 100));
  const cloudUsedKb = cloudBytes === null ? 0 : Math.round(cloudBytes / 1024);
  const biggestPart = useMemo(() => {
    if (!showCloudBanner || !vault.doc) return null;
    const sizeParts = measureVaultSize(vault.doc);
    return (
      [
        ['журнал аудита', sizeParts.auditLog],
        ['позиции', sizeParts.items],
        ['заявки', sizeParts.memos],
        ['надгробия удалённых', sizeParts.tombstones],
        ['прочее', sizeParts.rest],
      ] as [string, number][]
    ).sort((a, b) => b[1] - a[1])[0];
  }, [showCloudBanner, vault.doc]);

  if (vault.state === 'loading') {
    return (
      <div className="gate-backdrop">
        <div className="muted">Загрузка рабочего пространства...</div>
      </div>
    );
  }

  if (vault.state !== 'ready' || !vault.doc) {
    return (
      <VaultGate
        mode={vault.state === 'create' ? 'create' : 'unlock'}
        biometricAvailable={vault.biometricAvailable}
        biometricEnabled={vault.biometricEnabled}
        cloudEnabled={Boolean(vault.cloudConfig)}
        busy={vault.busy}
        error={vault.error}
        onCreate={vault.createVault}
        onUnlock={vault.unlockVault}
        onCloudLogin={vault.cloudLogin}
        onUnlockBiometric={vault.unlockWithBiometric}
        onRestoreVaultFile={vault.restoreFromVaultFile}
      />
    );
  }

  const doc = vault.doc;
  const activeCount = doc.items.filter((it) => isActiveForOrder(it.status)).length;
  const partialCount = doc.items.filter((it) => it.status === 'partial_received').length;
  const currentMeta = NAV_ITEMS.find((n) => n.id === tab)!;

  return (
    <div className={`app-shell ${vault.privacyMode ? 'privacy-active' : ''}`}>
      <aside className="sidebar">
        <div className="brand">
          <img src="./favicon.svg" alt="" width={32} height={32} />
          <div className="brand-text">
            <div className="brand-title">KitFlow</div>
            <div className="brand-sub">Локальные заявки</div>
          </div>
        </div>

        <nav className="nav-list" aria-label="Основная навигация">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                className={`nav-btn ${tab === item.id ? 'active' : ''}`}
                onClick={() => selectTab(item.id)}
                title={item.label}
              >
                <Icon size={17} />
                <span className="nav-label-full">{item.label}</span>
                <span className="nav-label-short">{item.short}</span>
                {item.id === 'requests' && activeCount > 0 && (
                  <span className="nav-badge">{activeCount}</span>
                )}
                {item.id === 'journal' && partialCount > 0 && (
                  <span className="nav-badge warn">{partialCount}</span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <button
            className="nav-btn"
            onClick={() => vault.setPrivacyMode((p) => !p)}
            title="Alt+H"
          >
            {vault.privacyMode ? <EyeOff size={16} /> : <Eye size={16} />}
            <span className="nav-label-full">{vault.privacyMode ? 'Показать данные' : 'Скрыть данные'}</span>
          </button>
          <button
            className="nav-btn"
            onClick={() => setDark((d) => !d)}
            title={dark ? 'Светлая тема' : 'Тёмная тема'}
          >
            {dark ? <Sun size={16} /> : <Moon size={16} />}
            <span className="nav-label-full">{dark ? 'Светлая тема' : 'Тёмная тема'}</span>
          </button>
          <button
            className="nav-btn"
            onClick={vault.lockVault}
            title="Alt+L"
            style={{ color: 'var(--danger)' }}
          >
            <Lock size={16} />
            <span className="nav-label-full">Выйти</span>
          </button>
          <div className="muted sidebar-version" style={{ fontSize: 10.5, padding: '2px 12px 0' }}>
            KitFlow v{APP_VERSION}
          </div>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="btn btn-sm topbar-menu-btn"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-label="Меню разделов"
              aria-expanded={mobileMenuOpen}
            >
              <Menu size={18} />
            </button>
            <div className="topbar-title">{currentMeta.label}</div>
          </div>
          <div className="topbar-actions">
            {vault.cloudUser && (
              <button
                className="btn btn-sm hide-watch"
                onClick={() => void vault.syncNow()}
                title={
                  vault.syncStatus === 'error'
                    ? vault.syncError ?? 'Ошибка синхронизации'
                    : vault.lastSyncedAt
                      ? `Синхронизировано: ${new Date(vault.lastSyncedAt).toLocaleTimeString('ru-RU')}`
                      : 'Синхронизировать сейчас'
                }
              >
                {vault.syncStatus === 'syncing' ? (
                  <RefreshCw size={13} />
                ) : (
                  <Cloud size={13} />
                )}
                <span className="hide-xs">
                  {vault.syncStatus === 'syncing'
                    ? 'Синхр...'
                    : vault.syncStatus === 'error'
                      ? 'Повторить'
                      : 'Облако'}
                </span>
              </button>
            )}
            {tab !== 'import' && (
              <button
                className="btn btn-primary btn-sm hide-watch"
                onClick={() => selectTab('import')}
                title="Alt+I"
                aria-label="Импорт"
              >
                <FileUp size={14} /> <span className="hide-xs">Импорт</span>
              </button>
            )}
            <span className="badge badge-success hide-watch" title="Данные зашифрованы локально">
              <Lock size={11} />
            </span>
            <button
              className="btn btn-sm hide-watch"
              onClick={() => vault.setPrivacyMode((p) => !p)}
              title="Alt+H"
              aria-label={vault.privacyMode ? 'Показать данные' : 'Скрыть данные'}
            >
              {vault.privacyMode ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
            <button
              className="btn btn-sm"
              onClick={vault.lockVault}
              title="Выйти (Alt+L)"
              aria-label="Выйти"
            >
              <Lock size={14} /> <span className="hide-xs">Выйти</span>
            </button>
          </div>
        </header>

        <main className="content">
          {showCloudBanner && biggestPart && (
            <div
              className={`alert ${cloudLevel === 'critical' ? 'alert-danger' : 'alert-warn'}`}
              role="status"
              style={{ marginBottom: 12 }}
            >
              <AlertTriangle size={16} style={{ flexShrink: 0 }} />
              <span>
                Облачная копия занимает {cloudPct}% лимита ({cloudUsedKb} из {cloudLimitKb} КБ). При
                100% синхронизация перестанет сохранять изменения. Больше всего места:{' '}
                {biggestPart[0]} — {Math.round(biggestPart[1] / 1024)} КБ.
              </span>
            </div>
          )}
          {tab === 'dashboard' && (
            <DashboardView doc={doc} onNavigate={(t) => selectTab(t as TabId)} />
          )}
          {tab === 'requests' && (
            <RequestsView
              doc={doc}
              cards={vault.cards}
              onUpdateDoc={vault.updateDoc}
              onSaveCard={vault.saveProductCard}
              onDeleteCard={vault.deleteProductCard}
              onImportCards={vault.importProductCards}
              onNotify={vault.notify}
              onGetAttachment={vault.getEncryptedAttachment}
              onDeleteAttachment={vault.deleteEncryptedAttachment}
              onNavigate={(t) => selectTab(t as TabId)}
            />
          )}
          {tab === 'import' && (
            <ImportView
              doc={doc}
              onUpdateDoc={vault.updateDoc}
              onPutAttachment={vault.putEncryptedAttachment}
              onNotify={vault.notify}
              productCards={vault.cards}
            />
          )}
          {tab === 'letters' && (
            <OrdersLettersView doc={doc} onUpdateDoc={vault.updateDoc} onNotify={vault.notify} />
          )}
          {tab === 'limits' && <LimitSpecView doc={doc} onNotify={vault.notify} />}
          {tab === 'catalog' && (
            <CatalogView doc={doc} onUpdateDoc={vault.updateDoc} onNotify={vault.notify} />
          )}
          {tab === 'journal' && (
            <JournalView
              doc={doc}
              cards={vault.cards}
              onUpdateDoc={vault.updateDoc}
              onSaveCard={vault.saveProductCard}
              onDeleteCard={vault.deleteProductCard}
              onNotify={vault.notify}
            />
          )}
          {tab === 'check' && <CheckView doc={doc} />}
          {tab === 'settings' && (
            <SettingsView
              doc={doc}
              biometricAvailable={vault.biometricAvailable}
              biometricEnabled={vault.biometricEnabled}
              lockOnHidden={vault.lockOnHidden}
              onSetLockOnHidden={vault.setLockOnHidden}
              cloudUser={vault.cloudUser}
              cloudVaultBytes={vault.cloudVaultBytes}
              syncStatus={vault.syncStatus}
              lastSyncedAt={vault.lastSyncedAt}
              syncError={vault.syncError}
              onSyncNow={vault.syncNow}
              onImportCards={vault.importProductCards}
              onUpdateDoc={vault.updateDoc}
              onEnableBiometric={vault.enableBiometric}
              onDisableBiometric={vault.disableBiometric}
              onChangePassphrase={vault.changePassphrase}
              onDestroyVault={vault.destroyVaultCompletely}
              onNotify={vault.notify}
            />
          )}
        </main>
      </div>

      <nav className="mobile-tabbar" aria-label="Мобильная навигация">
        {PRIMARY_MOBILE_TABS.map((id) => {
          const item = NAV_ITEMS.find((n) => n.id === id)!;
          const Icon = item.icon;
          const badge =
            id === 'requests' ? activeCount : id === 'journal' ? partialCount : 0;
          return (
            <button
              key={id}
              className={`mobile-tab ${tab === id && !mobileMenuOpen ? 'active' : ''}`}
              onClick={() => selectTab(id)}
            >
              <span className="mobile-tab-icon">
                <Icon size={20} />
                {badge > 0 && (
                  <span className={`mobile-tab-badge ${id === 'journal' ? 'warn' : ''}`}>
                    {badge > 99 ? '99+' : badge}
                  </span>
                )}
              </span>
              <span>{item.short}</span>
            </button>
          );
        })}
        <button
          className={`mobile-tab ${mobileMenuOpen || MORE_TABS.includes(tab) ? 'active' : ''}`}
          onClick={() => setMobileMenuOpen((v) => !v)}
          aria-expanded={mobileMenuOpen}
        >
          <span className="mobile-tab-icon">
            <Menu size={20} />
          </span>
          <span>Ещё</span>
        </button>
      </nav>

      {mobileMenuOpen && (
        <div
          className="nav-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Все разделы KitFlow"
          onClick={() => setMobileMenuOpen(false)}
        >
          <div className="nav-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="nav-sheet-header">
              <div className="row-inline" style={{ gap: 8, minWidth: 0 }}>
                <img src="./favicon.svg" alt="" width={24} height={24} />
                <strong style={{ fontSize: 15 }}>KitFlow</strong>
                <span className="muted" style={{ fontSize: 11 }}>
                  v{APP_VERSION}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                aria-label="Закрыть меню"
                onClick={() => setMobileMenuOpen(false)}
              >
                <X size={16} />
              </button>
            </div>

            <div className="nav-sheet-grid">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const badge =
                  item.id === 'requests'
                    ? activeCount
                    : item.id === 'journal'
                      ? partialCount
                      : 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`nav-sheet-item ${tab === item.id ? 'active' : ''}`}
                    onClick={() => selectTab(item.id)}
                  >
                    <Icon size={18} />
                    <span className="nav-sheet-item-label">{item.label}</span>
                    {badge > 0 && (
                      <span className={`nav-badge ${item.id === 'journal' ? 'warn' : ''}`}>
                        {badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="nav-sheet-actions">
              {vault.cloudUser && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    void vault.syncNow();
                    setMobileMenuOpen(false);
                  }}
                >
                  {vault.syncStatus === 'syncing' ? (
                    <RefreshCw size={15} />
                  ) : (
                    <Cloud size={15} />
                  )}
                  <span>
                    {vault.syncStatus === 'syncing'
                      ? 'Синхронизация...'
                      : vault.syncStatus === 'error'
                        ? 'Повторить синхронизацию'
                        : 'Синхронизировать облако'}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="btn"
                onClick={() => {
                  vault.setPrivacyMode((p) => !p);
                  setMobileMenuOpen(false);
                }}
              >
                {vault.privacyMode ? <EyeOff size={15} /> : <Eye size={15} />}
                <span>{vault.privacyMode ? 'Показать данные' : 'Скрыть данные'}</span>
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setDark((d) => !d);
                  setMobileMenuOpen(false);
                }}
              >
                {dark ? <Sun size={15} /> : <Moon size={15} />}
                <span>{dark ? 'Светлая тема' : 'Тёмная тема'}</span>
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  setMobileMenuOpen(false);
                  vault.lockVault();
                }}
              >
                <Lock size={15} />
                <span>Выйти</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {vault.toast && (
        <div className="toast" role="status">
          <span>{vault.toast.message}</span>
          {vault.toast.action && (
            <button
              type="button"
              className="toast-action"
              onClick={() => vault.toast?.action?.onClick()}
            >
              {vault.toast.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
export default App;
