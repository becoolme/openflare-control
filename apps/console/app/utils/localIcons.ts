// Hand-maintained nav icons for sections the v3 console design does not have.
// `icons.ts` is generated and must not be edited; add new icons here instead.
import { NAV_ICONS } from './icons'

export const LOCAL_NAV_ICONS = {
  Hosts:
    '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4M7 12l3-3 2 2 4-4"/>',
} as const

/** Generated design icons plus the hand-maintained ones. */
export const ALL_NAV_ICONS = { ...NAV_ICONS, ...LOCAL_NAV_ICONS }

export type NavIconKey = keyof typeof ALL_NAV_ICONS
