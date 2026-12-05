import React from 'react';
import { usePreferences } from '../state/preferences';
import { useClientUpdateState, pickClientBadge } from '../state/clientUpdateState';

interface HeaderProps {
  activeSessionName: string | null;
  onNewSession: () => void;
  onOpenPreferences?: () => void;
}

export default function Header({ activeSessionName, onNewSession, onOpenPreferences }: HeaderProps): React.ReactElement {
  const { prefs } = usePreferences();
  const { uiColors } = prefs;
  const updateState = useClientUpdateState();
  const badge = pickClientBadge(updateState);

  const badgeColor = badge === 'update' ? '#3b82f6' : badge === 'rollback' ? '#f59e0b' : null;
  const badgeTitle =
    badge === 'update' && updateState.available
      ? `Switchboard ${updateState.available.version} is available — click Preferences to update.`
      : badge === 'rollback' && updateState.pending
      ? `Switchboard reverted from ${updateState.pending.targetVersion} — check the logs.`
      : '';

  return (
    <div
      data-testid="header"
      style={{
        height: 44,
        minHeight: 44,
        backgroundColor: uiColors.headerBg,
        borderBottom: `1px solid ${uiColors.headerBorder}`,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '0 16px',
      }}
    >
      <span style={{ fontSize: 'inherit', fontWeight: 600, color: uiColors.headerText, display: 'flex', alignItems: 'center', gap: 8 }}>
        {activeSessionName || 'Switchboard'}
        {badgeColor && (
          <span
            data-testid="client-update-badge"
            data-badge={badge}
            title={badgeTitle}
            onClick={onOpenPreferences}
            style={{
              display: 'inline-block',
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: badgeColor,
              cursor: onOpenPreferences ? 'pointer' : 'default',
            }}
          />
        )}
      </span>
      <div style={{ display: 'flex', gap: 8 }}>
        {onOpenPreferences && (
          <button
            data-testid="preferences-button"
            onClick={onOpenPreferences}
            title="Preferences (Ctrl+,)"
            style={{
              backgroundColor: uiColors.buttonBg,
              color: uiColors.buttonText,
              border: 'none',
              borderRadius: 4,
              padding: '6px 10px',
              fontSize: 'inherit',
              cursor: 'pointer',
            }}
          >
            &#9881;
          </button>
        )}
        <button
          data-testid="new-session-button"
          onClick={onNewSession}
          title="New Session (Ctrl+N)"
          style={{
            backgroundColor: uiColors.buttonBg,
            color: uiColors.buttonText,
            border: 'none',
            borderRadius: 4,
            padding: '6px 12px',
            fontSize: 'inherit',
            cursor: 'pointer',
          }}
        >
          + New Session
        </button>
      </div>
    </div>
  );
}
