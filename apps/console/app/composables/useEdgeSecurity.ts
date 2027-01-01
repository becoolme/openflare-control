/**
 * State and API calls behind the edge security pages (firewall rules, rate
 * limiting, IP lists, events, analytics). One instance per mounted
 * EdgeSecurity: it loads the team policy from
 * `GET /api/v1/teams/:team/edge-security`, keeps the open rule or list draft
 * and publishes the whole policy with `PUT` on the same path. The section
 * components read it through `injectEdgeSecurity()`.
 */
import { computed, inject, provide, ref, watch, type InjectionKey } from 'vue'
import type { AnalyticsRow } from '~/components/EdgeAnalytics.vue'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'

/** One page per section; `limits` are rules with the `limit` action. */
export type EdgeSection = 'firewall' | 'limits' | 'lists' | 'events' | 'analytics'
export const EDGE_SECTIONS: readonly EdgeSection[] = [
  'firewall',
  'limits',
  'lists',
  'events',
  'analytics',
]
/** IP lists belong to the team, so a resource-scoped view has no lists section. */
export const EDGE_RESOURCE_SECTIONS: readonly EdgeSection[] = [
  'firewall',
  'limits',
  'events',
  'analytics',
]

export const EDGE_FIELDS = [
  'ip',
  'list',
  'country',
  'asn',
  'host',
  'path',
  'method',
  'agent',
  'header',
  'query',
] as const
export const EDGE_COUNT_BY = ['ip', 'ipHost', 'ipPath', 'ipHostPath', 'identity'] as const

export type EdgeMatch = { field: string; op: string; value: string; name: string }
export type EdgeRule = {
  id: string
  name: string
  action: string
  enabled: boolean
  simulate: boolean
  resource: string
  host: string
  port: string
  rate: number
  period: number
  priority?: number
  skipRules?: string[]
  countBy?: string
  mitigationSeconds?: number
  burst: number
  groups: EdgeMatch[][]
}
export type EdgeList = { id: string; name: string; entries: string[] }
export type EdgeEvent = {
  time: number
  action: string
  simulate: boolean
  rule: string
  resource: string
  host: string
  country: string | null
  asn: number | null
}
export type EdgeView = {
  analytics?: AnalyticsRow[]
  revision: number
  rules: EdgeRule[]
  lists: EdgeList[]
  resources: {
    id: string
    name: string
    kind: string
    hosts: string[]
    ports: string[]
    cell: string
  }[]
  events: EdgeEvent[]
}

export interface EdgeSecurityProps {
  team: string
  section: EdgeSection
  resource?: string
  hostname?: string
  domains?: { hostname: string; portName: string }[]
}

export function byPriority(a: EdgeRule, b: EdgeRule) {
  return (a.priority ?? 1000) - (b.priority ?? 1000)
}

function canSkip(source: EdgeRule, target: EdgeRule, sourceIndex: number, targetIndex: number) {
  return (
    target.resource === source.resource &&
    target.action !== 'skip' &&
    target.id !== source.id &&
    (target.action === 'limit' ||
      byPriority(target, source) > 0 ||
      (byPriority(target, source) === 0 && sourceIndex >= 0 && targetIndex > sourceIndex))
  )
}

function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, '0')
  ).join('')
}

export function edgeCondition(): EdgeMatch {
  return { field: 'path', op: 'prefix', value: '', name: '' }
}

export function edgeOperators(field: string) {
  const options = ['is', 'not']
  if (!['ip', 'list', 'country', 'asn'].includes(field)) options.push('prefix', 'contains')
  if (['ip', 'country', 'asn', 'header', 'agent', 'query'].includes(field)) options.push('missing')
  return options
}

function ruleDraft(rule: EdgeRule | undefined) {
  return rule ? JSON.stringify(rule) : ''
}

export function useEdgeSecurity(props: EdgeSecurityProps) {
  const { t } = useI18n()
  const tr = (key: string) => t('edge.' + key)
  const edgeMessage = (key: string, params?: Record<string, string | number>) =>
    t('edge.' + key, params)
  const { principal, legacyBasicAuth } = useConsoleAuth()
  const allowed = computed(() => principal.value?.kind === 'admin' || legacyBasicAuth.value)
  let generation = 0
  const endpoint = computed(
    () => '/api/v1/teams/' + encodeURIComponent(props.team) + '/edge-security'
  )
  const data = ref<EdgeView>()
  const action = useAction()
  const section = computed(() => props.section)
  const edit = ref<EdgeRule>()
  const editBaseline = ref('')
  const list = ref<EdgeList>()
  const listBaseline = ref('')
  const addresses = ref('')
  const removing = ref('')
  const failed = ref(false)
  const loading = ref(false)
  const target = computed(() => data.value?.resources.find((r) => r.id === edit.value?.resource))
  const selectedHost = ref(props.hostname || '')
  const current = computed(() => data.value?.resources.find((r) => r.id === props.resource))
  const events = computed(
    () =>
      data.value?.events.filter(
        (e) =>
          (!selectedHost.value || e.host === selectedHost.value) &&
          (!props.resource || e.resource === props.resource)
      ) ?? []
  )
  const selectedPort = computed(
    () => props.domains?.find((d) => d.hostname === selectedHost.value)?.portName
  )
  const editsPathOrQuery = computed(
    () =>
      edit.value?.groups.some((group) =>
        group.some((m) => m.field === 'path' || m.field === 'query')
      ) ?? false
  )
  const rules = computed(
    () =>
      data.value?.rules
        .filter(
          (r) =>
            (!selectedHost.value || !r.host || r.host === selectedHost.value) &&
            (!selectedPort.value || !r.port || r.port === selectedPort.value) &&
            (!props.resource || !r.resource || r.resource === props.resource) &&
            (r.action === 'limit') === (section.value === 'limits')
        )
        .sort(byPriority) ?? []
  )
  const windowSize = ref('24h')
  const referencedBy = computed(() => {
    const refs = new Map<string, string[]>()
    for (const r of data.value?.rules ?? []) {
      for (const id of r.skipRules ?? []) refs.set(id, [...(refs.get(id) ?? []), r.name])
    }
    return refs
  })
  const conflict = computed(() => {
    const target = edit.value
    if (!target) return
    const all = data.value?.rules ?? []
    const position = all.findIndex((x) => x.id === target.id)
    return all.find(
      (source, i) => source.skipRules?.includes(target.id) && !canSkip(source, target, i, position)
    )
  })
  const candidates = computed(() => {
    const r = edit.value
    if (!r || r.action !== 'skip') return []
    const all = data.value?.rules ?? []
    const position = all.findIndex((x) => x.id === r.id)
    return all
      .filter((x, i) => canSkip(r, x, position, i))
      .sort(
        (a, b) => Number(a.action === 'limit') - Number(b.action === 'limit') || byPriority(a, b)
      )
  })
  function pruneTargets() {
    const r = edit.value
    if (r?.skipRules)
      r.skipRules = r.skipRules.filter((id) => candidates.value.some((x) => x.id === id))
  }
  const invalidSkip = computed(() => {
    const r = edit.value
    return (
      r?.action === 'skip' &&
      (!r.groups.length ||
        !r.skipRules?.length ||
        r.skipRules.some((id) => !candidates.value.some((x) => x.id === id)))
    )
  })
  function changeAction(r: EdgeRule) {
    if (r.action === 'skip') {
      r.skipRules = []
      if (r.priority === 1000) r.priority = 100
      if (!r.groups.length) r.groups = [[edgeCondition()]]
    } else delete r.skipRules
  }
  function resetScope(rule: EdgeRule) {
    if (rule.action === 'skip') rule.skipRules = []
    rule.host = ''
    rule.port = ''
  }
  function resetMatch(m: EdgeMatch) {
    m.op = 'is'
    m.value = ''
    m.name = ''
  }
  function removeMatch(rule: EdgeRule, i: number, j: number) {
    const group = rule.groups[i]
    if (!group) return
    group.splice(j, 1)
    if (!group.length) rule.groups.splice(i, 1)
  }
  function template(key: string) {
    if (action.pending.value) return
    start()
    const r = edit.value!
    r.name = tr(key)
    const match = (value: string, op = 'is', field = 'path'): EdgeMatch => ({
      value,
      op,
      field,
      name: '',
    })
    if (key === 'sensitive')
      r.groups = [[match('/.env')], [match('/.git/', 'prefix')], [match('/.git')]]
    if (key === 'adminPath') r.groups = [[match('/admin')], [match('/admin/', 'prefix')]]
    if (key === 'login') {
      r.groups = [[match('/login'), match('POST', 'is', 'method')]]
      r.rate = 5
      r.burst = 2
    }
  }
  function close(force = false) {
    if (action.pending.value && !force) return
    edit.value = undefined
    editBaseline.value = ''
    list.value = undefined
    listBaseline.value = ''
    removing.value = ''
    action.error.value = null
  }
  async function refresh() {
    if (!allowed.value || action.pending.value) return
    const request = ++generation
    failed.value = false
    loading.value = true
    try {
      let url = endpoint.value
      if (section.value === 'analytics') {
        const params = new URLSearchParams({ window: windowSize.value })
        if (props.resource) params.set('resource', props.resource)
        if (selectedHost.value) params.set('host', selectedHost.value)
        url += '?' + params
      }
      const view = await consoleApi<EdgeView>(url)
      if (request === generation) data.value = view
    } catch {
      if (request === generation) failed.value = true
    } finally {
      if (request === generation) loading.value = false
    }
  }
  watch(
    [allowed, endpoint, () => props.resource],
    () => {
      generation++
      loading.value = false
      data.value = undefined
      selectedHost.value = props.hostname || ''
      close(true)
      void refresh()
    },
    { immediate: true }
  )
  watch(
    () => props.hostname,
    (host) => {
      if (!action.pending.value) close()
      selectedHost.value = host || ''
    }
  )
  watch(selectedHost, () => {
    removing.value = ''
  })
  // A resource-scoped view switches sections in place: drop the open editor,
  // and fetch analytics (a different query) when that section opens.
  watch(section, (next) => {
    close()
    if (next === 'analytics') void refresh()
  })
  watch([windowSize, selectedHost], () => {
    if (section.value === 'analytics') void refresh()
  })
  function start(rule?: EdgeRule) {
    if (action.pending.value) return
    close()
    edit.value = rule
      ? JSON.parse(JSON.stringify(rule))
      : {
          id: newId(),
          name: '',
          resource: props.resource || '',
          port: '',
          host: selectedHost.value,
          action: section.value === 'limits' ? 'limit' : 'block',
          simulate: true,
          enabled: true,
          rate: 60,
          period: 60,
          burst: 10,
          groups: [],
        }
    const draft = edit.value!
    draft.priority ??= 1000
    if (draft.action === 'limit') {
      draft.countBy ??= 'ip'
      draft.mitigationSeconds ??= 0
    }
    editBaseline.value = ruleDraft(draft)
  }
  function listDraft(item: EdgeList | undefined) {
    return item ? JSON.stringify({ item, addresses: addresses.value }) : ''
  }
  function editList(item?: EdgeList) {
    if (action.pending.value) return
    close()
    list.value = item
      ? { id: item.id, name: item.name, entries: [...item.entries] }
      : { id: newId(), name: '', entries: [] }
    addresses.value = item?.entries.join('\n') ?? ''
    listBaseline.value = listDraft(list.value)
  }
  const dirty = computed(
    () =>
      (edit.value !== undefined && ruleDraft(edit.value) !== editBaseline.value) ||
      (list.value !== undefined && listDraft(list.value) !== listBaseline.value)
  )
  useDirtyGuard(dirty)
  function scope(r: EdgeRule) {
    if (!r.resource) return props.resource ? tr('inherited') : tr('all')
    const item = data.value?.resources.find((x) => x.id === r.resource)
    return r.host || (item?.name || r.resource) + (r.port ? ' / ' + r.port : '')
  }
  async function publish(rule?: EdgeRule, group?: EdgeList, remove = '') {
    if (!data.value || loading.value || !allowed.value || action.pending.value) return
    if (
      (rule && (invalidSkip.value || conflict.value)) ||
      (remove && referencedBy.value.has(remove))
    )
      return
    const request = generation
    const submittedEdit = edit.value
    const submittedEditDraft = ruleDraft(edit.value)
    const submittedList = list.value
    const submittedListDraft = listDraft(list.value)
    const submittedRule = rule ? (JSON.parse(JSON.stringify(rule)) as EdgeRule) : undefined
    if (submittedRule?.priority === 1000) delete submittedRule.priority
    if (submittedRule?.countBy === 'ip') delete submittedRule.countBy
    if (submittedRule?.mitigationSeconds === 0) delete submittedRule.mitigationSeconds
    if (submittedRule?.action === 'log') submittedRule.simulate = false
    const submittedGroup = group ? (JSON.parse(JSON.stringify(group)) as EdgeList) : undefined
    const submittedName =
      submittedRule?.name.trim() ||
      submittedGroup?.name.trim() ||
      (remove
        ? [...data.value.rules, ...data.value.lists].find((x) => x.id === remove)?.name?.trim()
        : '')
    const { rules, lists, revision } = data.value
    function update<T extends { id: string }>(items: T[], item?: T) {
      const kept = items.filter((x) => x.id !== remove)
      if (item && !kept.some((x) => x.id === item.id)) return [...kept, item]
      return kept.map((x) => (item && x.id === item.id ? item : x))
    }
    const body = {
      revision,
      rules: update(rules, submittedRule),
      lists: update(lists, submittedGroup),
    }
    const result = await action.run(
      () => consoleApi<{ revision?: number }>(endpoint.value, { method: 'PUT', body }),
      {
        success: submittedName
          ? edgeMessage('publishedNamed', { name: submittedName })
          : tr('published'),
      }
    )
    if (request !== generation) {
      action.error.value = null
      if (allowed.value && !data.value) await refresh()
      return
    }
    if (result === undefined) return
    if (data.value) {
      const nextRevision =
        typeof result?.revision === 'number' ? result.revision : data.value.revision + 1
      data.value = {
        ...data.value,
        revision: nextRevision,
        rules: body.rules,
        lists: body.lists,
      }
    }
    const sameEditor = rule
      ? edit.value === submittedEdit && ruleDraft(edit.value) === submittedEditDraft
      : group
        ? list.value === submittedList && listDraft(list.value) === submittedListDraft
        : edit.value === submittedEdit && list.value === submittedList
    if (sameEditor) {
      close()
      await refresh()
    } else if (!rule && !group) {
      removing.value = ''
    }
  }
  function saveList() {
    if (list.value)
      void publish(undefined, {
        ...list.value,
        entries: [...new Set(addresses.value.split(/[\s,]+/).filter(Boolean))],
      })
  }
  function armRemove(id: string) {
    if (!action.pending.value) removing.value = id
  }
  function cancelRemove() {
    if (!action.pending.value) removing.value = ''
  }
  return {
    props,
    tr,
    edgeMessage,
    allowed,
    data,
    action,
    section,
    edit,
    list,
    addresses,
    removing,
    failed,
    loading,
    target,
    selectedHost,
    current,
    events,
    editsPathOrQuery,
    rules,
    windowSize,
    referencedBy,
    conflict,
    candidates,
    invalidSkip,
    pruneTargets,
    changeAction,
    resetScope,
    resetMatch,
    removeMatch,
    template,
    close,
    refresh,
    start,
    editList,
    scope,
    publish,
    saveList,
    armRemove,
    cancelRemove,
  }
}

export type EdgeSecurityState = ReturnType<typeof useEdgeSecurity>
const EDGE_SECURITY: InjectionKey<EdgeSecurityState> = Symbol('edge-security')

export function provideEdgeSecurity(state: EdgeSecurityState) {
  provide(EDGE_SECURITY, state)
}

/** The state of the EdgeSecurity that renders this section component. */
export function injectEdgeSecurity(): EdgeSecurityState {
  const state = inject(EDGE_SECURITY)
  // ux-lint-ignore: script-copy developer error for a misplaced component, never shown to users
  if (!state) throw new Error('Edge security section used outside EdgeSecurity')
  return state
}
