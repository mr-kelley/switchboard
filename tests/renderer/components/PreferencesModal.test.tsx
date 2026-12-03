import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockUsePreferences } from '../../helpers/mock-preferences';

const mockResetPrefs = vi.fn();
const mockUpdatePrefs = vi.fn();

vi.mock('../../../src/renderer/state/preferences', () => ({
  usePreferences: () => ({
    ...mockUsePreferences,
    resetPrefs: mockResetPrefs,
    updatePrefs: mockUpdatePrefs,
  }),
  PreferencesProvider: ({ children }: { children: React.ReactNode }) => children,
}));

import PreferencesModal from '../../../src/renderer/components/PreferencesModal';

beforeEach(() => {
  (window as any).switchboard = {
    platform: 'linux',
    daemon: {
      statuses: vi.fn().mockResolvedValue([]),
      addAndConnect: vi.fn().mockResolvedValue('daemon-id-1'),
    },
    localDaemon: {
      status: vi.fn().mockResolvedValue({ supported: false }),
    },
    desktopIntegration: {
      status: vi.fn().mockResolvedValue({ supported: false }),
    },
  };
});

describe('PreferencesModal', () => {
  it('renders when isOpen is true', () => {
    render(<PreferencesModal isOpen={true} onClose={vi.fn()} />);
    expect(screen.getByTestId('preferences-modal')).toBeInTheDocument();
  });

  it('does not render when isOpen is false', () => {
    render(<PreferencesModal isOpen={false} onClose={vi.fn()} />);
    expect(screen.queryByTestId('preferences-modal')).not.toBeInTheDocument();
  });

  it('shows theme dropdown with all presets', () => {
    render(<PreferencesModal isOpen={true} onClose={vi.fn()} />);
    const select = screen.getByTestId('theme-select') as HTMLSelectElement;
    const options = Array.from(select.options).map((o) => o.value);
    expect(options).toContain('catppuccin-mocha');
    expect(options).toContain('dracula');
    expect(options).toContain('nord');
  });

  it('reset button calls resetPrefs', () => {
    render(<PreferencesModal isOpen={true} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('prefs-reset-button'));
    expect(mockResetPrefs).toHaveBeenCalled();
  });

  it('close button calls onClose', () => {
    const onClose = vi.fn();
    render(<PreferencesModal isOpen={true} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('prefs-close-button'));
    expect(onClose).toHaveBeenCalled();
  });

  it('switching theme section tabs works', () => {
    render(<PreferencesModal isOpen={true} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('prefs-tab-font'));
    expect(screen.getByText('Terminal Font Family')).toBeInTheDocument();
  });

  describe('Add Daemon — display name', () => {
    it('passes host as the display label when display-name field is blank', async () => {
      render(<PreferencesModal isOpen={true} onClose={vi.fn()} />);
      fireEvent.click(screen.getByTestId('prefs-tab-daemons'));

      const inputs = screen.getAllByRole('textbox') as HTMLInputElement[];
      // Host input is first; port is second; display-name is third (keyed by testid below).
      fireEvent.change(inputs[0], { target: { value: 'myhost' } });

      fireEvent.click(screen.getByText('Connect'));
      await waitFor(() => {
        expect((window as any).switchboard.daemon.addAndConnect).toHaveBeenCalledWith('myhost', 3717, 'myhost');
      });
    });

    it('passes the trimmed display name when provided, letting two daemons on one host be distinguished', async () => {
      render(<PreferencesModal isOpen={true} onClose={vi.fn()} />);
      fireEvent.click(screen.getByTestId('prefs-tab-daemons'));

      const inputs = screen.getAllByRole('textbox') as HTMLInputElement[];
      fireEvent.change(inputs[0], { target: { value: 'myhost' } });
      fireEvent.change(inputs[1], { target: { value: '3718' } });
      fireEvent.change(screen.getByTestId('add-daemon-display-name'), {
        target: { value: '  myhost (ops)  ' },
      });

      fireEvent.click(screen.getByText('Connect'));
      await waitFor(() => {
        expect((window as any).switchboard.daemon.addAndConnect).toHaveBeenCalledWith('myhost', 3718, 'myhost (ops)');
      });
    });
  });
});
