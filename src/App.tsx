import React, { useEffect, useState } from 'react';
import {
  BookOpen,
  Calculator,
  ClipboardList,
  Cloud,
  Eye,
  EyeOff,
  FileUp,
  History,
  LayoutDashboard,
  Lock,
  Mail,
  Moon,
  RefreshCw,
  Settings,
  Sun,
} from 'lucide-react';
import { VaultGate } from './components/VaultGate';
import { isActiveForOrder } from './core/domain/schema';
import { useVaultStore } from './hooks/useVaultStore';
import { CatalogView } from './views/CatalogView';
import { DashboardView } from './views/DashboardView';
import { ImportView } from './views/ImportView';
import { JournalView } from './views/JournalView';
import { LimitSpecView } from './views/LimitSpecView';
import { OrdersLettersView } from './views/OrdersLettersView';
import { RequestsView } from './views/RequestsView';
import { SettingsView } from './views/SettingsView';

type TabId =
  | 'dashboard'
  | 'requests'
  | 'import'
  | 'letters'
  | 'limits'
  | 'catalog'
  | 'journal'
  | 'settings';

const NAV_ITEMS: { id: TabId; label: string; short: string; icon: React.ComponentType<{ size?: number }> }[] = [
  { id: 'requests', label: 'Заявки', short: 'Заявки', icon: ClipboardList },
  { id: 'import', label: 'Импорт PDF / Excel', short: 'Импорт', icon: FileUp },
  { id: 'letters', label: 'Заказ и письма', short: 'Письма', icon: Mail },
  { id: 'limits', label: 'Лимит и спец.', short: 'Лимит', icon: Calculator },
  { id: 'catalog', label: 'Справочник', short: 'Справ.', icon: BookOpen },
  { id: 'journal', label: 'Журнал', short: 'Журнал', icon: History },
  { id: 'dashboard', label: 'Обзор', short: 'Обзор', icon: LayoutDashboard },
  { id: 'settings', label: 'Настройки', short: 'Настр.', icon: Settings },
];

export function App() {
  const vault = useVaultStore();
  const [tab, setTab] = useState<TabId>('requests');
  const [dark, setDark] = useState(
    () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches,
  );

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  }, [dark]);

  useEffect(() => {
    if (vault.state !== 'ready') {
      setTab('requests');
    }
  }, [vault.state]);

  // Global hotkeys (Alt+L lock, Alt+H privacy, Alt+I import, Alt+R requests)
  useEffect(() => {
    if (vault.state !== 'ready') return;
    const onKey = (e: KeyboardEvent) => {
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
        setTab('import');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [vault]);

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
          <div>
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
                onClick={() => setTab(item.id)}
              >
                <Icon size={17} />
                <span>{item.label}</span>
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
            <span>{vault.privacyMode ? 'Показать данные' : 'Скрыть данные'}</span>
          </button>
          <button className="nav-btn" onClick={() => setDark((d) => !d)}>
            {dark ? <Sun size={16} /> : <Moon size={16} />}
            <span>{dark ? 'Светлая тема' : 'Тёмная тема'}</span>
          </button>
          <button
            className="nav-btn"
            onClick={vault.lockVault}
            title="Alt+L"
            style={{ color: 'var(--danger)' }}
          >
            <Lock size={16} />
            <span>Выйти</span>
          </button>
          <div className="muted" style={{ fontSize: 10.5, padding: '2px 12px 0' }}>
            KitFlow v1.7.0
          </div>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-title">{currentMeta.label}</div>
          <div className="topbar-actions">
            {vault.cloudUser && (
              <button
                className="btn btn-sm"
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
                )}{' '}
                {vault.syncStatus === 'syncing'
                  ? 'Синхр...'
                  : vault.syncStatus === 'error'
                    ? 'Повторить'
                    : 'Облако'}
              </button>
            )}
            {tab !== 'import' && (
              <button
                className="btn btn-primary btn-sm"
                onClick={() => setTab('import')}
                title="Alt+I"
              >
                <FileUp size={14} /> Импорт
              </button>
            )}
            <span className="badge badge-success" title="Данные зашифрованы локально">
              <Lock size={11} />
            </span>
            <button
              className="btn btn-sm"
              onClick={() => vault.setPrivacyMode((p) => !p)}
              title="Alt+H"
            >
              {vault.privacyMode ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
            <button className="btn btn-sm" onClick={vault.lockVault} title="Выйти (Alt+L)">
              <Lock size={14} /> Выйти
            </button>
          </div>
        </header>

        <main className="content">
          {tab === 'dashboard' && (
            <DashboardView doc={doc} onNavigate={(t) => setTab(t as TabId)} />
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
              onNavigate={(t) => setTab(t as TabId)}
            />
          )}
          {tab === 'import' && (
            <ImportView
              doc={doc}
              onUpdateDoc={vault.updateDoc}
              onPutAttachment={vault.putEncryptedAttachment}
              onNotify={vault.notify}
            />
          )}
          {tab === 'letters' && (
            <OrdersLettersView doc={doc} onUpdateDoc={vault.updateDoc} onNotify={vault.notify} />
          )}
          {tab === 'limits' && <LimitSpecView doc={doc} onNotify={vault.notify} />}
          {tab === 'catalog' && (
            <CatalogView doc={doc} onUpdateDoc={vault.updateDoc} onNotify={vault.notify} />
          )}
          {tab === 'journal' && <JournalView doc={doc} onUpdateDoc={vault.updateDoc} />}
          {tab === 'settings' && (
            <SettingsView
              doc={doc}
              biometricAvailable={vault.biometricAvailable}
              biometricEnabled={vault.biometricEnabled}
              lockOnHidden={vault.lockOnHidden}
              onSetLockOnHidden={vault.setLockOnHidden}
              cloudUser={vault.cloudUser}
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
        {(['requests', 'import', 'letters', 'dashboard', 'settings'] as TabId[]).map((id) => {
          const item = NAV_ITEMS.find((n) => n.id === id)!;
          const Icon = item.icon;
          return (
            <button
              key={id}
              className={`mobile-tab ${tab === id ? 'active' : ''}`}
              onClick={() => setTab(id)}
            >
              <Icon size={20} />
              <span>{item.short}</span>
            </button>
          );
        })}
      </nav>

      {vault.toast && <div className="toast">{vault.toast}</div>}
    </div>
  );
}
export default App;
