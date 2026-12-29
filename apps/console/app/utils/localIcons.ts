// Hand-maintained nav icons for sections the v3 console design does not have.
// `icons.ts` is generated and must not be edited; add new icons here instead.
import { NAV_ICONS } from './icons'

export const LOCAL_NAV_ICONS = {
  Apps: '<rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/><path d="M17.25 13.5v7.5M13.5 17.25H21"/>',
  BrowserRun: '<circle cx="12" cy="12" r="8"/><path d="M4 12h16M8 8l-3 4 3 4M16 8l3 4-3 4"/>',
  Security: '<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3Z"/><path d="m9 12 2 2 4-4"/>',
  SecurityFirewall:
    '<rect x="3" y="5" width="18" height="14" rx="1.5"/><path d="M3 9.7h18M3 14.3h18M9 5v4.7M15 5v4.7M6 9.7v4.6M12 9.7v4.6M18 9.7v4.6M9 14.3V19M15 14.3V19"/>',
  SecurityRateLimits:
    '<path d="M4 17a8 8 0 1 1 16 0"/><path d="m12 17 4-5"/><circle cx="12" cy="17" r="1.2"/>',
  SecurityIpLists:
    '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="5" cy="6" r="1.2"/><circle cx="5" cy="12" r="1.2"/><circle cx="5" cy="18" r="1.2"/>',
  SecurityEvents: '<path d="M3 12h4l2-6 4 12 2-6h6"/>',
  SecurityAnalytics: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  Features:
    '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2.5"/><circle cx="8" cy="17" r="2.5"/>',
  Audit:
    '<path d="M7 3h8l4 4v14H7z"/><path d="M15 3v4h4M10 11h6M10 15h6M10 19h3"/><path d="M4 7v14"/>',
  Users:
    '<circle cx="8" cy="6.5" r="3"/><path d="M3 19c.8-3.1 2.6-4.7 5-4.7s4.2 1.6 5 4.7"/><circle cx="16.5" cy="8" r="2.3"/><path d="M14.5 14.2c2.4.1 4 1.5 4.7 4"/>',
  Hosts:
    '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4M7 12l3-3 2 2 4-4"/>',
  Tail: '<path d="M4 17c2-2 4-2 6 0s4 2 6 0 4-2 6 0"/><path d="M4 12c2-2 4-2 6 0s4 2 6 0 4-2 6 0"/><circle cx="18" cy="6" r="2"/>',
  Operations:
    '<rect x="4" y="4" width="16" height="5" rx="1.5"/><rect x="4" y="11" width="16" height="5" rx="1.5"/><path d="M8 6.5h.01M8 13.5h.01M12 19l2 2 4-4"/>',
  Analytics:
    '<path d="M4 19V5"/><path d="M4 19h16"/><path d="M7 15l4-5 3 3 5-7"/><circle cx="7" cy="15" r="1"/><circle cx="11" cy="10" r="1"/><circle cx="14" cy="13" r="1"/><circle cx="19" cy="6" r="1"/>',
  Notifications: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  Alerts: '<path d="M12 3l10 17H2z"/><path d="M12 10v4M12 17.5v.5"/>',
  SettingsAccount:
    '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c1.2-3.4 3.6-5 7-5s5.8 1.6 7 5"/>',
  SettingsTeam:
    '<circle cx="8" cy="8" r="3"/><path d="M3 19c.8-3 2.6-4.5 5-4.5s4.2 1.5 5 4.5"/><circle cx="16.5" cy="9" r="2.2"/><path d="M14.5 14.6c2.3.2 3.8 1.5 4.5 3.9"/>',
  SettingsPlatform:
    '<rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/><path d="M7 7h.01M7 17h.01M12 7h5M12 17h5"/>',
  SettingsIntegrations: '<path d="M8 8H6a4 4 0 0 0 0 8h2M16 8h2a4 4 0 0 1 0 8h-2M9 12h6"/>',
  Extension:
    '<path d="M9 4h6v3a2 2 0 1 0 4 0V4h1a1 1 0 0 1 1 1v5h-3a2 2 0 1 0 0 4h3v5a1 1 0 0 1-1 1h-5v-3a2 2 0 1 0-4 0v3H5a1 1 0 0 1-1-1v-5h3a2 2 0 1 0 0-4H4V5a1 1 0 0 1 1-1h4Z"/>',
  Extensions:
    '<path d="M9 4h6v3a2 2 0 1 0 4 0V4h1a1 1 0 0 1 1 1v5h-3a2 2 0 1 0 0 4h3v5a1 1 0 0 1-1 1h-5v-3a2 2 0 1 0-4 0v3H5a1 1 0 0 1-1-1v-5h3a2 2 0 1 0 0-4H4V5a1 1 0 0 1 1-1h4Z"/>',
} as const

/** Generated design icons plus the hand-maintained ones. */
export const ALL_NAV_ICONS = { ...NAV_ICONS, ...LOCAL_NAV_ICONS }

export type NavIconKey = keyof typeof ALL_NAV_ICONS
