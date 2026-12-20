import {
  computed,
  onBeforeUnmount,
  shallowRef,
  shallowReactive,
  toValue,
  watch,
  type MaybeRefOrGetter,
} from 'vue'
import { useI18n } from '~/composables/useI18n'
import { sameVersionValue } from '~/utils/versionDiff'

/**
 * Shared unsaved-work registry. A page or editor registers its dirty state;
 * the shell uses the aggregate for context switches, route middleware uses it
 * for in-app navigation, and the browser hook is attached only while work is
 * actually dirty.
 */
interface DirtyRegistration {
  dirty: () => boolean
  /** Whether replacing the team/cell context can discard this state. */
  contextSensitive: boolean
  /** Whether a same-page navigation that only changes the query can discard
   *  this state. Defaults to true (conservative): several pages remount on
   *  query keys or reset forms in query watchers, and a false positive only
   *  costs a confirmation. Page-level state that provably survives frequent
   *  in-page query moves (wizard sources, console tabs) opts out. */
  querySensitive: boolean
}

interface DirtyGuardOptions {
  /** Set false for system or fixed-resource state that survives a team/cell switch. */
  contextSensitive?: boolean
  /** Set false only when this state provably survives the in-page query
   *  navigations its page actually performs (for example a source switch or
   *  console tab that never resets or unmounts it). */
  querySensitive?: boolean
}

interface ConfirmDirtyDiscardOptions {
  /** Only consider dirty state that a team/cell switch can discard. */
  contextSwitch?: boolean
  /** Only consider dirty state that a same-page query navigation can discard. */
  queryChange?: boolean
}

const registrations = shallowReactive<DirtyRegistration[]>([])
let beforeUnloadListening = false

function anyDirty(options: ConfirmDirtyDiscardOptions = {}) {
  return registrations.some(
    (entry) =>
      entry.dirty() &&
      (!options.contextSwitch || entry.contextSensitive) &&
      (!options.queryChange || entry.querySensitive)
  )
}

export const dirtyGuardActive = computed(() => anyDirty())
export const contextDirtyGuardActive = computed(() => anyDirty({ contextSwitch: true }))

export function dirtyGuardMessage() {
  return useI18n().t('dirtyGuard.discardChanges')
}

function onBeforeUnload(event: BeforeUnloadEvent) {
  if (!dirtyGuardActive.value) return
  event.preventDefault()
  // Modern browsers replace this with their own text; the localized string is
  // still the same copy used by the in-app confirmations where it is shown.
  event.returnValue = dirtyGuardMessage()
}

function syncBeforeUnloadListener() {
  if (typeof window === 'undefined') return
  if (dirtyGuardActive.value && !beforeUnloadListening) {
    window.addEventListener('beforeunload', onBeforeUnload)
    beforeUnloadListening = true
  } else if (!dirtyGuardActive.value && beforeUnloadListening) {
    window.removeEventListener('beforeunload', onBeforeUnload)
    beforeUnloadListening = false
  }
}

interface PendingDirtyConfirmation {
  promise: Promise<boolean>
  resolve: (confirmed: boolean) => void
}

const pendingConfirmation = shallowRef<PendingDirtyConfirmation | null>(null)
export const dirtyGuardConfirmOpen = computed(() => pendingConfirmation.value !== null)

/**
 * Ask through the shell's shared alert dialog. Concurrent requests share the
 * one prompt: the guard protects the aggregate dirty state, not one form at a
 * time, so a second modal would repeat the same question about the same work.
 */
export function confirmDirtyDiscard(options: ConfirmDirtyDiscardOptions = {}) {
  const active =
    options.contextSwitch || options.queryChange ? anyDirty(options) : dirtyGuardActive.value
  if (!active) return Promise.resolve(true)
  if (typeof window === 'undefined') return Promise.resolve(false)
  if (pendingConfirmation.value) return pendingConfirmation.value.promise
  let resolve: ((confirmed: boolean) => void) | null = null
  const promise = new Promise<boolean>((resolvePromise) => {
    resolve = resolvePromise
  })
  pendingConfirmation.value = { promise, resolve: resolve! }
  return promise
}

export function answerDirtyDiscard(confirmed: boolean) {
  const pending = pendingConfirmation.value
  if (!pending) return
  pendingConfirmation.value = null
  pending.resolve(confirmed)
}

/** Register one dirty source for the lifetime of the calling component. */
export function useDirtyGuard(dirty: MaybeRefOrGetter<boolean>, options: DirtyGuardOptions = {}) {
  const registration: DirtyRegistration = {
    dirty: () => toValue(dirty) === true,
    contextSensitive: options.contextSensitive !== false,
    querySensitive: options.querySensitive !== false,
  }
  registrations.push(registration)
  const stop = watch(() => registration.dirty(), syncBeforeUnloadListener, {
    immediate: true,
    flush: 'sync',
  })
  onBeforeUnmount(() => {
    stop()
    const index = registrations.indexOf(registration)
    if (index >= 0) registrations.splice(index, 1)
    syncBeforeUnloadListener()
  })
  return { active: dirtyGuardActive, confirmDiscard: confirmDirtyDiscard }
}

type RouteLike = {
  path: string
  hash: string
  query: Record<string, unknown>
}

/** A hash-only move never unmounts the dirty component or reloads its data. */
export function isHashOnlyNavigation(to: RouteLike, from: RouteLike) {
  return to.path === from.path && to.hash !== from.hash && sameVersionValue(to.query, from.query)
}
