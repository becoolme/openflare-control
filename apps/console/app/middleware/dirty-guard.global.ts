import { confirmDirtyDiscard, isHashOnlyNavigation } from '~/composables/useDirtyGuard'

/** Unsaved editors share one navigation confirmation. Hash-only moves cannot
 *  discard component state and stay navigation-neutral. A same-page query
 *  move (tab or source switch) keeps every page-level form alive, so it only
 *  answers for the few registrations a query watcher can reset. */
export default defineNuxtRouteMiddleware(async (to, from) => {
  if (typeof window === 'undefined' || isHashOnlyNavigation(to, from)) return
  const queryChange = to.path === from.path
  if (!(await confirmDirtyDiscard({ queryChange }))) return false
})
