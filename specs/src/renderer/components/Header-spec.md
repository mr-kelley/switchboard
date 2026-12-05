---
title: Header Component Specification
version: 0.2.0
maintained_by: claude
domain_tags: [renderer, react, ui]
status: active
governs: src/renderer/components/Header.tsx
---

# Purpose
Render the top header bar showing the active project name, the client self-update badge, the preferences button, and the New Session button.

# Behavior
- Displays the active session's project name, or "Switchboard" if none active.
- **Sprint 29.** Renders a 6px version-state badge next to the title when `useClientUpdateState()` has one to show:
  - `pickClientBadge === 'update'` → blue (`#3b82f6`); tooltip names the available version and prompts the operator to open Preferences.
  - `pickClientBadge === 'rollback'` → amber (`#f59e0b`); tooltip names the failed target version.
  - `pickClientBadge === 'current'` → no badge.
  - Clicking the badge calls `onOpenPreferences` (when provided), so the operator lands on Preferences → About.
- Preferences button (gear) triggers `onOpenPreferences`.
- "+ New Session" button triggers `onNewSession`.

# Props
```typescript
interface HeaderProps {
  activeSessionName: string | null;
  onNewSession: () => void;
  onOpenPreferences?: () => void;
}
```

# Exports
- `Header` (default export).

# Dependencies
- `useClientUpdateState` + `pickClientBadge` from `src/renderer/state/clientUpdateState.ts`.

# Test Strategy
- Unit test: shows session name when provided.
- Unit test: shows "Switchboard" when no active session.
- Unit test: button triggers callback on click.
- Unit test: badge is absent when no update + no rollback.
- Unit test: badge renders blue when an update is available; tooltip names the version.
- Unit test: badge renders amber when the pending marker is `reverted`.
