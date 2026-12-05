import React, { useState, useEffect, useCallback } from 'react';
import { usePreferences } from '../state/preferences';
import { THEME_PRESETS } from '../../shared/themes';
import { DEFAULT_SHORTCUTS } from '../hooks/useKeyboardShortcuts';
import RemoteProvisioningModal from './RemoteProvisioningModal';

interface DaemonStatus {
  id: string;
  name: string;
  status: string;
  sessionCount: number;
}

interface LocalServiceStatus {
  installed: boolean;
  running: boolean;
  pid?: number;
  installBlocked?: boolean;
  installBlockedReason?: string;
}

function LocalServiceSection({ uiColors, labelStyle }: {
  uiColors: Record<string, string>;
  labelStyle: React.CSSProperties;
}): React.ReactElement | null {
  const isLinux = window.switchboard.platform === 'linux';
  const [status, setStatus] = useState<LocalServiceStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      const s = await window.switchboard.daemon.localService.status();
      setStatus(s);
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    if (!isLinux) return;
    refresh();
  }, [refresh, isLinux]);

  if (!isLinux) return null;

  const run = async (op: () => Promise<LocalServiceStatus>, confirmMsg?: string) => {
    if (confirmMsg && !window.confirm(confirmMsg)) return;
    setBusy(true);
    setError('');
    try {
      const s = await op();
      setStatus(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const btn: React.CSSProperties = {
    padding: '2px 10px', fontSize: 11, backgroundColor: 'transparent',
    border: `1px solid ${uiColors.inputBorder}`, borderRadius: 3,
    color: uiColors.appText, cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.6 : 1,
  };

  return (
    <div style={{ marginBottom: 20 }}>
      <label style={labelStyle}>Localhost service</label>
      <div style={{ fontSize: 12, color: uiColors.appTextMuted, marginBottom: 8 }}>
        Install the localhost daemon as a systemd user service so sessions survive client restarts.
      </div>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '6px 8px', backgroundColor: uiColors.inputBg, borderRadius: 4,
      }}>
        {status === null ? (
          <span style={{ fontSize: 12, color: uiColors.appTextMuted }}>Checking…</span>
        ) : !status.installed ? (
          <>
            <span style={{ flex: 1, fontSize: 13, color: uiColors.appText }}>
              {status.installBlocked ? 'Install unavailable' : 'Not installed'}
            </span>
            {!status.installBlocked && (
              <button
                data-testid="local-service-install"
                onClick={() => run(() => window.switchboard.daemon.localService.install(),
                  'Install Switchboard daemon as a systemd user service?\n\nThe daemon will auto-start on login and survive client restarts.')}
                disabled={busy}
                style={btn}
              >Install</button>
            )}
          </>
        ) : status.running ? (
          <>
            <span style={{ flex: 1, fontSize: 13, color: uiColors.appText }}>
              Running{status.pid ? ` (PID ${status.pid})` : ''}
            </span>
            <button
              data-testid="local-service-restart"
              onClick={() => run(() => window.switchboard.daemon.localService.restart())}
              disabled={busy} style={btn}
            >Restart</button>
            <button
              data-testid="local-service-stop"
              onClick={() => run(() => window.switchboard.daemon.localService.stop())}
              disabled={busy} style={btn}
            >Stop</button>
            <button
              data-testid="local-service-uninstall"
              onClick={() => run(() => window.switchboard.daemon.localService.uninstall(),
                'Uninstall the systemd user service?\n\nThe daemon will no longer auto-start; the client will spawn it as a child process instead.')}
              disabled={busy}
              style={{ ...btn, color: uiColors.errorText, borderColor: uiColors.errorText }}
            >Uninstall</button>
          </>
        ) : (
          <>
            <span style={{ flex: 1, fontSize: 13, color: uiColors.appText }}>Installed, stopped</span>
            <button
              data-testid="local-service-start"
              onClick={() => run(() => window.switchboard.daemon.localService.start())}
              disabled={busy} style={btn}
            >Start</button>
            <button
              data-testid="local-service-uninstall"
              onClick={() => run(() => window.switchboard.daemon.localService.uninstall(),
                'Uninstall the systemd user service?')}
              disabled={busy}
              style={{ ...btn, color: uiColors.errorText, borderColor: uiColors.errorText }}
            >Uninstall</button>
          </>
        )}
      </div>
      {error && (
        <div style={{ color: uiColors.errorText, fontSize: 12, marginTop: 6 }}>{error}</div>
      )}
      {status?.installBlocked && status.installBlockedReason && (
        <div style={{ color: uiColors.appTextMuted, fontSize: 11, marginTop: 6, fontStyle: 'italic' }}>
          {status.installBlockedReason}
        </div>
      )}
    </div>
  );
}

interface DesktopIntegrationStatusUI {
  supported: boolean;
  installed: boolean;
  appImagePath: string | null;
  desktopPath: string;
}

function DesktopIntegrationSection({ uiColors, labelStyle }: {
  uiColors: Record<string, string>;
  labelStyle: React.CSSProperties;
}): React.ReactElement | null {
  const [status, setStatus] = useState<DesktopIntegrationStatusUI | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      const s = await (window as any).switchboard.desktopIntegration.status();
      setStatus(s);
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  if (!status) return null;
  // Only show the section when we're running as an AppImage; on other packaging
  // the desktop entry is handled by the system installer (apt, snap, etc.).
  if (!status.supported) return null;

  const handleUninstall = async () => {
    if (!window.confirm(
      'Remove the Switchboard desktop entry and icons from your applications menu?\n\nThe AppImage itself will not be affected. Re-launching the AppImage will re-install the entry.'
    )) return;
    setBusy(true);
    setError('');
    try {
      const r = await (window as any).switchboard.desktopIntegration.uninstall();
      setStatus(r.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const btn: React.CSSProperties = {
    padding: '2px 10px', fontSize: 11, backgroundColor: 'transparent',
    border: `1px solid ${uiColors.inputBorder}`, borderRadius: 3,
    color: uiColors.appText, cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.6 : 1,
  };

  return (
    <div style={{ marginBottom: 20 }}>
      <label style={labelStyle}>Desktop integration</label>
      <div style={{ fontSize: 12, color: uiColors.appTextMuted, marginBottom: 8 }}>
        Registers Switchboard in your applications menu so the correct icon and name appear in the dock and window list.
      </div>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '6px 8px', backgroundColor: uiColors.inputBg, borderRadius: 4,
      }}>
        <span style={{ flex: 1, fontSize: 13, color: uiColors.appText }}>
          {status.installed ? 'Installed' : 'Not installed'}
        </span>
        {status.installed && (
          <button
            data-testid="desktop-integration-uninstall"
            onClick={handleUninstall}
            disabled={busy}
            style={{ ...btn, color: uiColors.errorText, borderColor: uiColors.errorText }}
          >Uninstall</button>
        )}
      </div>
      {error && (
        <div style={{ color: uiColors.errorText, fontSize: 12, marginTop: 6 }}>{error}</div>
      )}
    </div>
  );
}

function AboutSection({ uiColors, labelStyle }: {
  uiColors: Record<string, string>;
  labelStyle: React.CSSProperties;
}): React.ReactElement {
  const [currentVersion, setCurrentVersion] = useState('');
  const [selfUpdateable, setSelfUpdateable] = useState(false);
  const [available, setAvailable] = useState<import('../../shared/types').ClientAvailableUpdate | null>(null);
  const [pending, setPending] = useState<{ status: string; targetVersion: string; previousVersion: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    const api = window.switchboard?.client;
    if (!api) return;
    try {
      const [v, su, av, pe] = await Promise.all([
        api.currentVersion(),
        api.isSelfUpdateable(),
        api.availableUpdate(),
        api.pendingStatus(),
      ]);
      setCurrentVersion(v);
      setSelfUpdateable(su);
      setAvailable(av);
      setPending(pe);
    } catch {
      /* defensive */
    }
  }, []);

  useEffect(() => {
    refresh();
    const api = window.switchboard?.client;
    if (!api || typeof api.onAvailableChanged !== 'function') return;
    const unsubscribe = api.onAvailableChanged((u) => setAvailable(u));
    return () => unsubscribe();
  }, [refresh]);

  const handleCheck = async () => {
    setChecking(true);
    setError('');
    try {
      await refresh();
    } finally {
      setChecking(false);
    }
  };

  const handleUpdate = async () => {
    if (!available) return;
    const sizeMB = (available.assetSize / (1024 * 1024)).toFixed(1);
    if (!window.confirm(
      `Switchboard will download ${available.assetName} (${sizeMB} MB) and restart into ${available.version}.\n\n` +
      `Running remote sessions will stay running; local sessions on the Switchboard client will be interrupted while the client restarts.\n\n` +
      `Continue?`
    )) return;
    setTriggering(true);
    setError('');
    try {
      await window.switchboard.client.triggerUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setTriggering(false);
    }
  };

  const btn: React.CSSProperties = {
    padding: '4px 12px', fontSize: 12, backgroundColor: 'transparent',
    border: `1px solid ${uiColors.inputBorder}`, borderRadius: 3,
    color: uiColors.appText, cursor: 'pointer',
  };
  const primaryBtn: React.CSSProperties = {
    ...btn,
    backgroundColor: uiColors.buttonPrimaryBg,
    color: uiColors.buttonPrimaryText,
    border: 'none',
  };

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <label style={labelStyle}>Version</label>
        <div style={{ fontSize: 13, color: uiColors.appText }} data-testid="about-current-version">
          Switchboard {currentVersion || '(unknown)'}
        </div>
      </div>

      {pending?.status === 'reverted' && (
        <div
          data-testid="about-reverted-banner"
          style={{
            marginBottom: 20,
            padding: '8px 10px',
            backgroundColor: uiColors.inputBg,
            border: `1px solid #f59e0b`,
            borderRadius: 4,
            fontSize: 12,
            color: uiColors.appText,
          }}
        >
          Switchboard reverted from {pending.targetVersion} after the new version failed to launch.
          Check the logs for details; the previous version is running again.
        </div>
      )}

      {!selfUpdateable ? (
        <div style={{ marginBottom: 20, fontSize: 12, color: uiColors.appTextMuted }} data-testid="about-not-selfupdateable">
          Switchboard can't update itself from this install location. To enable automatic updates, run the AppImage from a user-writable path
          (for example, <code>~/Applications/Switchboard.AppImage</code>).
        </div>
      ) : (
        <div style={{ marginBottom: 20 }}>
          <label style={labelStyle}>Updates</label>
          <div style={{
            display: 'flex', alignItems: 'center', gap: 8,
            padding: '6px 8px', backgroundColor: uiColors.inputBg, borderRadius: 4,
          }}>
            <span style={{ flex: 1, fontSize: 13, color: uiColors.appText }} data-testid="about-update-status">
              {available
                ? `Update available: ${available.version}`
                : 'You are on the latest version.'}
            </span>
            <button
              data-testid="about-check-button"
              onClick={handleCheck}
              disabled={checking || triggering}
              style={{ ...btn, opacity: checking ? 0.6 : 1 }}
            >
              {checking ? 'Checking…' : 'Check now'}
            </button>
            {available && (
              <button
                data-testid="about-update-button"
                onClick={handleUpdate}
                disabled={triggering}
                style={{ ...primaryBtn, opacity: triggering ? 0.6 : 1 }}
              >
                {triggering ? 'Updating…' : `Update to ${available.version}…`}
              </button>
            )}
          </div>
          {error && (
            <div style={{ color: uiColors.errorText, fontSize: 12, marginTop: 6 }}>{error}</div>
          )}
        </div>
      )}
    </div>
  );
}

function DaemonSection({ uiColors, inputStyle, labelStyle }: {
  uiColors: Record<string, string>;
  inputStyle: React.CSSProperties;
  labelStyle: React.CSSProperties;
}): React.ReactElement {
  const [host, setHost] = useState('');
  const [port, setPort] = useState('3717');
  const [displayName, setDisplayName] = useState('');
  const [error, setError] = useState('');
  const [statuses, setStatuses] = useState<DaemonStatus[]>([]);
  const [remoteModalOpen, setRemoteModalOpen] = useState(false);

  const refreshStatuses = useCallback(async () => {
    try {
      const s = await window.switchboard.daemon.statuses();
      setStatuses(s);
    } catch {
      // Daemon API may not be available
    }
  }, []);

  useEffect(() => {
    refreshStatuses();
    const interval = setInterval(refreshStatuses, 3000);
    return () => clearInterval(interval);
  }, [refreshStatuses]);

  const handleAdd = async () => {
    setError('');
    if (!host.trim()) {
      setError('Host is required');
      return;
    }
    const portNum = parseInt(port, 10);
    if (!portNum || portNum < 1 || portNum > 65535) {
      setError('Invalid port');
      return;
    }
    const nameTrimmed = displayName.trim();
    const label = nameTrimmed || host.trim();
    try {
      await window.switchboard.daemon.addAndConnect(host.trim(), portNum, label);
      setHost('');
      setPort('3717');
      setDisplayName('');
      refreshStatuses();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to connect');
    }
  };

  const handleDisconnect = async (daemonId: string) => {
    await window.switchboard.daemon.disconnect(daemonId);
    refreshStatuses();
  };

  const handleConnect = async (daemonId: string) => {
    await window.switchboard.daemon.connect(daemonId);
    refreshStatuses();
  };

  const handleRemove = async (daemonId: string) => {
    await window.switchboard.daemon.remove(daemonId);
    refreshStatuses();
  };

  const statusColor = (status: string) => {
    if (status === 'connected') return uiColors.statusWorking;
    if (status === 'reconnecting' || status === 'connecting' || status === 'authenticating') return uiColors.statusIdle;
    return uiColors.statusDefault;
  };

  const btnStyle: React.CSSProperties = {
    padding: '2px 8px', fontSize: 11, backgroundColor: 'transparent',
    border: `1px solid ${uiColors.inputBorder}`, borderRadius: 3, cursor: 'pointer',
  };

  return (
    <div>
      <div style={{ fontSize: 12, color: uiColors.appTextMuted, marginBottom: 12 }}>
        Connect to Switchboard daemons running on this machine or remote hosts.
      </div>

      <LocalServiceSection uiColors={uiColors} labelStyle={labelStyle} />
      <DesktopIntegrationSection uiColors={uiColors} labelStyle={labelStyle} />

      {statuses.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <label style={labelStyle}>Daemons</label>
          {statuses.map((d) => (
            <div key={d.id} style={{
              display: 'flex', alignItems: 'center', gap: 8,
              padding: '6px 8px', marginBottom: 4,
              backgroundColor: uiColors.inputBg, borderRadius: 4,
            }}>
              <span style={{
                width: 8, height: 8, borderRadius: '50%',
                backgroundColor: statusColor(d.status), flexShrink: 0,
              }} />
              <span style={{ flex: 1, fontSize: 13, color: uiColors.appText }}>{d.name}</span>
              <span style={{ fontSize: 11, color: uiColors.appTextMuted }}>{d.status} ({d.sessionCount} sessions)</span>
              {d.status === 'connected' ? (
                <button onClick={() => handleDisconnect(d.id)} style={{ ...btnStyle, color: uiColors.appTextMuted }}>Disconnect</button>
              ) : d.status === 'disconnected' ? (
                <>
                  <button onClick={() => handleConnect(d.id)} style={{ ...btnStyle, color: uiColors.appTextMuted }}>Connect</button>
                  <button onClick={() => handleRemove(d.id)} style={{ ...btnStyle, color: uiColors.errorText, borderColor: uiColors.errorText }}>Remove</button>
                </>
              ) : (
                <span style={{ fontSize: 11, color: uiColors.appTextFaint }}>...</span>
              )}
            </div>
          ))}
        </div>
      )}

      <label style={labelStyle}>Add Daemon</label>
      <div style={{ fontSize: 11, color: uiColors.appTextMuted, marginBottom: 8 }}>
        Client and daemon must both hold lab-CA-issued certs at ~/.switchboard/tls/.
        Connection succeeds when both sides validate. Use the optional display
        name to disambiguate multiple daemons on the same host (e.g. per-user
        daemons running on different ports).
      </div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
        <div style={{ flex: 1 }}>
          <input
            type="text"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            placeholder="hostname (FQDN) or IP"
            style={inputStyle}
          />
        </div>
        <div style={{ width: 80 }}>
          <input
            type="text"
            value={port}
            onChange={(e) => setPort(e.target.value)}
            placeholder="3717"
            style={inputStyle}
          />
        </div>
      </div>
      <div style={{ marginBottom: 14 }}>
        <input
          type="text"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder="display name (optional) — defaults to hostname"
          style={inputStyle}
          data-testid="add-daemon-display-name"
        />
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button
          onClick={handleAdd}
          style={{
            padding: '6px 14px', backgroundColor: uiColors.buttonPrimaryBg,
            color: uiColors.buttonPrimaryText, border: 'none', borderRadius: 4,
            fontSize: 12, fontWeight: 600, cursor: 'pointer',
          }}
        >
          Connect
        </button>
        {window.switchboard.platform === 'linux' && (
          <button
            data-testid="add-remote-daemon"
            onClick={() => setRemoteModalOpen(true)}
            style={{
              padding: '6px 14px', backgroundColor: 'transparent',
              color: uiColors.appText, border: `1px solid ${uiColors.inputBorder}`,
              borderRadius: 4, fontSize: 12, fontWeight: 600, cursor: 'pointer',
            }}
          >
            Provision remote daemon…
          </button>
        )}
      </div>

      {error && (
        <div style={{ color: uiColors.errorText, fontSize: 12, marginTop: 8 }}>{error}</div>
      )}

      <RemoteProvisioningModal
        isOpen={remoteModalOpen}
        onClose={() => { setRemoteModalOpen(false); refreshStatuses(); }}
      />
    </div>
  );
}

interface PreferencesModalProps {
  isOpen: boolean;
  onClose: () => void;
}

type Section = 'theme' | 'font' | 'backgrounds' | 'shortcuts' | 'terminal' | 'daemons' | 'about';

export default function PreferencesModal({ isOpen, onClose }: PreferencesModalProps): React.ReactElement | null {
  const { prefs, updatePrefs, resetPrefs } = usePreferences();
  const { uiColors } = prefs;
  const [activeSection, setActiveSection] = useState<Section>('theme');

  if (!isOpen) return null;

  const sections: { key: Section; label: string }[] = [
    { key: 'theme', label: 'Theme' },
    { key: 'font', label: 'Font' },
    { key: 'backgrounds', label: 'Backgrounds' },
    { key: 'shortcuts', label: 'Shortcuts' },
    { key: 'terminal', label: 'Terminal' },
    { key: 'daemons', label: 'Daemons' },
    { key: 'about', label: 'About' },
  ];

  const inputStyle: React.CSSProperties = {
    width: '100%',
    padding: '6px 8px',
    backgroundColor: uiColors.inputBg,
    color: uiColors.inputText,
    border: `1px solid ${uiColors.inputBorder}`,
    borderRadius: 4,
    fontSize: 13,
    outline: 'none',
  };

  const labelStyle: React.CSSProperties = {
    display: 'block',
    fontSize: 12,
    fontWeight: 600,
    color: uiColors.appTextMuted,
    marginBottom: 4,
  };

  const handleThemeChange = (themeName: string) => {
    const preset = THEME_PRESETS[themeName];
    if (preset) {
      updatePrefs({
        themeName,
        terminalColors: { ...preset.terminal },
        uiColors: { ...preset.ui },
      });
    }
  };

  const handleReset = () => {
    resetPrefs();
  };

  return (
    <div
      data-testid="prefs-modal-overlay"
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: uiColors.modalOverlayBg,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000,
      }}
    >
      <div
        data-testid="preferences-modal"
        onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: uiColors.modalBg,
          border: `1px solid ${uiColors.modalBorder}`,
          borderRadius: 8,
          width: 600,
          maxWidth: '90vw',
          maxHeight: '80vh',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        {/* Header */}
        <div style={{
          padding: '16px 20px',
          borderBottom: `1px solid ${uiColors.modalBorder}`,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}>
          <h2 style={{ fontSize: 16, fontWeight: 600, color: uiColors.modalText, margin: 0 }}>
            Preferences
          </h2>
          <button
            data-testid="prefs-close-button"
            onClick={onClose}
            style={{
              backgroundColor: 'transparent',
              border: 'none',
              color: uiColors.appTextMuted,
              fontSize: 18,
              cursor: 'pointer',
            }}
          >
            &#10005;
          </button>
        </div>

        <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
          {/* Section nav */}
          <div style={{
            width: 140,
            padding: '12px 8px',
            borderRight: `1px solid ${uiColors.modalBorder}`,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}>
            {sections.map((s) => (
              <button
                key={s.key}
                data-testid={`prefs-tab-${s.key}`}
                onClick={() => setActiveSection(s.key)}
                style={{
                  padding: '6px 10px',
                  backgroundColor: activeSection === s.key ? uiColors.tabActiveBg : 'transparent',
                  color: activeSection === s.key ? uiColors.tabActiveText : uiColors.tabInactiveText,
                  border: 'none',
                  borderRadius: 4,
                  fontSize: 13,
                  textAlign: 'left',
                  cursor: 'pointer',
                }}
              >
                {s.label}
              </button>
            ))}
          </div>

          {/* Section content */}
          <div style={{ flex: 1, padding: '16px 20px', overflowY: 'auto' }}>
            {activeSection === 'theme' && (
              <div>
                <div style={{ marginBottom: 16 }}>
                  <label style={labelStyle}>Theme Preset</label>
                  <select
                    data-testid="theme-select"
                    value={prefs.themeName}
                    onChange={(e) => handleThemeChange(e.target.value)}
                    style={{ ...inputStyle, cursor: 'pointer' }}
                  >
                    {Object.entries(THEME_PRESETS).map(([key, preset]) => (
                      <option key={key} value={key}>{preset.label}</option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {activeSection === 'font' && (
              <div>
                <div style={{ marginBottom: 14 }}>
                  <label style={labelStyle}>Terminal Font Family</label>
                  <input
                    type="text"
                    value={prefs.terminalFontFamily}
                    onChange={(e) => updatePrefs({ terminalFontFamily: e.target.value })}
                    style={inputStyle}
                  />
                </div>
                <div style={{ marginBottom: 14 }}>
                  <label style={labelStyle}>Terminal Font Size</label>
                  <input
                    type="number"
                    min={8}
                    max={32}
                    value={prefs.terminalFontSize}
                    onChange={(e) => updatePrefs({ terminalFontSize: Math.min(32, Math.max(8, parseInt(e.target.value) || 14)) })}
                    style={inputStyle}
                  />
                </div>
                <div style={{ marginBottom: 14 }}>
                  <label style={labelStyle}>Terminal Line Height</label>
                  <input
                    type="number"
                    min={1.0}
                    max={2.0}
                    step={0.1}
                    value={prefs.terminalLineHeight}
                    onChange={(e) => updatePrefs({ terminalLineHeight: Math.min(2.0, Math.max(1.0, parseFloat(e.target.value) || 1.2)) })}
                    style={inputStyle}
                  />
                </div>
                <div style={{ marginBottom: 14 }}>
                  <label style={labelStyle}>UI Font Family</label>
                  <input
                    type="text"
                    value={prefs.uiFontFamily}
                    onChange={(e) => updatePrefs({ uiFontFamily: e.target.value })}
                    style={inputStyle}
                  />
                </div>
                <div style={{ marginBottom: 14 }}>
                  <label style={labelStyle}>UI Font Size</label>
                  <input
                    type="number"
                    min={10}
                    max={24}
                    value={prefs.uiFontSize}
                    onChange={(e) => updatePrefs({ uiFontSize: Math.min(24, Math.max(10, parseInt(e.target.value) || 13)) })}
                    style={inputStyle}
                  />
                </div>
              </div>
            )}

            {activeSection === 'backgrounds' && (
              <div>
                <div style={{ marginBottom: 14 }}>
                  <label style={labelStyle}>Terminal Background Image</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      type="text"
                      value={prefs.terminalBackgroundImage || ''}
                      onChange={(e) => updatePrefs({ terminalBackgroundImage: e.target.value || null })}
                      placeholder="/path/to/image.png"
                      style={{ ...inputStyle, flex: 1 }}
                    />
                    <button
                      onClick={async () => {
                        const path = await window.switchboard.dialog.openFile();
                        if (path) updatePrefs({ terminalBackgroundImage: path });
                      }}
                      style={{
                        padding: '6px 12px',
                        backgroundColor: uiColors.buttonBg,
                        color: uiColors.buttonText,
                        border: `1px solid ${uiColors.buttonBorder}`,
                        borderRadius: 4,
                        fontSize: 12,
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      Browse...
                    </button>
                  </div>
                </div>
                <div style={{ marginBottom: 14 }}>
                  <label style={labelStyle}>Terminal Background Opacity ({prefs.terminalBackgroundOpacity.toFixed(1)})</label>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.1}
                    value={prefs.terminalBackgroundOpacity}
                    onChange={(e) => updatePrefs({ terminalBackgroundOpacity: parseFloat(e.target.value) })}
                    style={{ width: '100%' }}
                  />
                </div>
                <div style={{ marginBottom: 14 }}>
                  <label style={labelStyle}>Sidebar Background Image</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      type="text"
                      value={prefs.sidebarBackgroundImage || ''}
                      onChange={(e) => updatePrefs({ sidebarBackgroundImage: e.target.value || null })}
                      placeholder="/path/to/image.png"
                      style={{ ...inputStyle, flex: 1 }}
                    />
                    <button
                      onClick={async () => {
                        const path = await window.switchboard.dialog.openFile();
                        if (path) updatePrefs({ sidebarBackgroundImage: path });
                      }}
                      style={{
                        padding: '6px 12px',
                        backgroundColor: uiColors.buttonBg,
                        color: uiColors.buttonText,
                        border: `1px solid ${uiColors.buttonBorder}`,
                        borderRadius: 4,
                        fontSize: 12,
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      Browse...
                    </button>
                  </div>
                </div>
              </div>
            )}

            {activeSection === 'shortcuts' && (
              <div>
                <div style={{ fontSize: 12, color: uiColors.appTextMuted, marginBottom: 12 }}>
                  Current keyboard shortcut bindings. Edit via preferences.json for custom mappings.
                </div>
                <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ borderBottom: `1px solid ${uiColors.inputBorder}` }}>
                      <th style={{ textAlign: 'left', padding: '6px 8px', color: uiColors.appTextMuted }}>Action</th>
                      <th style={{ textAlign: 'left', padding: '6px 8px', color: uiColors.appTextMuted }}>Shortcut</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries({ ...DEFAULT_SHORTCUTS, ...prefs.shortcuts }).map(([action, shortcut]) => (
                      <tr key={action} style={{ borderBottom: `1px solid ${uiColors.inputBorder}` }}>
                        <td style={{ padding: '6px 8px', color: uiColors.appText }}>{action}</td>
                        <td style={{ padding: '6px 8px', color: uiColors.appTextMuted, fontFamily: 'monospace' }}>{shortcut}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {activeSection === 'terminal' && prefs.customCssPath !== undefined && (
              <div style={{ marginBottom: 14 }}>
                <label style={labelStyle}>Custom CSS Path</label>
                <input
                  type="text"
                  value={prefs.customCssPath || ''}
                  onChange={(e) => updatePrefs({ customCssPath: e.target.value || null })}
                  placeholder="/path/to/custom.css"
                  style={inputStyle}
                />
                <div style={{ fontSize: 11, color: uiColors.appTextFaint, marginTop: 4 }}>
                  Load a custom CSS file for advanced visual customization.
                </div>
              </div>
            )}

            {activeSection === 'terminal' && (
              <div>
                <div style={{ marginBottom: 14, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <input
                    type="checkbox"
                    checked={prefs.cursorBlink}
                    onChange={(e) => updatePrefs({ cursorBlink: e.target.checked })}
                    id="cursor-blink"
                  />
                  <label htmlFor="cursor-blink" style={{ fontSize: 13, color: uiColors.appText }}>Cursor Blink</label>
                </div>
                <div style={{ marginBottom: 14 }}>
                  <label style={labelStyle}>Scrollback Lines</label>
                  <input
                    type="number"
                    min={0}
                    max={100000}
                    value={prefs.scrollbackLines}
                    onChange={(e) => updatePrefs({ scrollbackLines: Math.min(100000, Math.max(0, parseInt(e.target.value) || 5000)) })}
                    style={inputStyle}
                  />
                </div>
              </div>
            )}

            {activeSection === 'daemons' && (
              <DaemonSection uiColors={uiColors} inputStyle={inputStyle} labelStyle={labelStyle} />
            )}

            {activeSection === 'about' && (
              <AboutSection uiColors={uiColors} labelStyle={labelStyle} />
            )}
          </div>
        </div>

        {/* Footer */}
        <div style={{
          padding: '12px 20px',
          borderTop: `1px solid ${uiColors.modalBorder}`,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}>
          <button
            data-testid="prefs-reset-button"
            onClick={handleReset}
            style={{
              padding: '6px 14px',
              backgroundColor: 'transparent',
              color: uiColors.errorText,
              border: `1px solid ${uiColors.errorText}`,
              borderRadius: 4,
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            Reset to Defaults
          </button>
          <button
            onClick={onClose}
            style={{
              padding: '6px 14px',
              backgroundColor: uiColors.buttonPrimaryBg,
              color: uiColors.buttonPrimaryText,
              border: 'none',
              borderRadius: 4,
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
