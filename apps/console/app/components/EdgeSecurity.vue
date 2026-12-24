<script setup lang="ts">
import { formatDate, formatDuration } from '~/utils/format'
import EdgeAnalytics, { type AnalyticsRow } from './EdgeAnalytics.vue'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { createRowKeyer } from '~/utils/rowKeys'
const props = defineProps<{
  team: string
  resource?: string
  hostname?: string
  domains?: { hostname: string; portName: string }[]
}>()
const { t } = useI18n()
const rowKey = createRowKeyer()
const tr = (key: string) => t('edge.' + key)
const fmtTime = (ms: number) => formatDate(ms)
const edgeMessage = (key: string, params?: Record<string, string | number>) =>
  t('edge.' + key, params)
const fields = [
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
]
type Match = { field: string; op: string; value: string; name: string }
type Rule = {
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
  groups: Match[][]
}
type List = { id: string; name: string; entries: string[] }
type View = {
  analytics?: AnalyticsRow[]
  revision: number
  rules: Rule[]
  lists: List[]
  resources: {
    id: string
    name: string
    kind: string
    hosts: string[]
    ports: string[]
    cell: string
  }[]
  events: {
    time: number
    action: string
    simulate: boolean
    rule: string
    resource: string
    host: string
    country: string | null
    asn: number | null
  }[]
}
const { principal, legacyBasicAuth } = useConsoleAuth()
const allowed = computed(() => principal.value?.kind === 'admin' || legacyBasicAuth.value)
let generation = 0
const endpoint = computed(
  () => '/api/v1/teams/' + encodeURIComponent(props.team) + '/edge-security'
)
const data = ref<View>()
const action = useAction()
const tab = ref('firewall')
const tabs = computed(() =>
  props.resource
    ? ['firewall', 'limits', 'events', 'analytics']
    : ['firewall', 'limits', 'lists', 'events', 'analytics']
)
const edit = ref<Rule>()
const editBaseline = ref('')
const list = ref<List>()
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
          (r.action === 'limit') === (tab.value === 'limits')
      )
      .sort(byPriority) ?? []
)
const windowSize = ref('24h')
watch([windowSize, selectedHost, tab], () => {
  if (tab.value === 'analytics') void refresh()
})
function byPriority(a: Rule, b: Rule) {
  return (a.priority ?? 1000) - (b.priority ?? 1000)
}
function canSkip(source: Rule, target: Rule, sourceIndex: number, targetIndex: number) {
  return (
    target.resource === source.resource &&
    target.action !== 'skip' &&
    target.id !== source.id &&
    (target.action === 'limit' ||
      byPriority(target, source) > 0 ||
      (byPriority(target, source) === 0 && sourceIndex >= 0 && targetIndex > sourceIndex))
  )
}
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
    .sort((a, b) => Number(a.action === 'limit') - Number(b.action === 'limit') || byPriority(a, b))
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
function changeAction(r: Rule) {
  if (r.action === 'skip') {
    r.skipRules = []
    if (r.priority === 1000) r.priority = 100
    if (!r.groups.length) r.groups = [[condition()]]
  } else delete r.skipRules
}
function changeTab(key: string) {
  if (action.pending.value) return
  close()
  tab.value = key
}
function resetScope(rule: Rule) {
  if (rule.action === 'skip') rule.skipRules = []
  rule.host = ''
  rule.port = ''
}
function resetMatch(m: Match) {
  m.op = 'is'
  m.value = ''
  m.name = ''
}
function removeMatch(rule: Rule, i: number, j: number) {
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
  const match = (value: string, op = 'is', field = 'path'): Match => ({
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
function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, '0')
  ).join('')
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
    if (tab.value === 'analytics') {
      const params = new URLSearchParams({ window: windowSize.value })
      if (props.resource) params.set('resource', props.resource)
      if (selectedHost.value) params.set('host', selectedHost.value)
      url += '?' + params
    }
    const view = await consoleApi<View>(url)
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
function start(rule?: Rule) {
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
        action: tab.value === 'limits' ? 'limit' : 'block',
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
function editList(item?: List) {
  if (action.pending.value) return
  close()
  list.value = item
    ? { id: item.id, name: item.name, entries: [...item.entries] }
    : { id: newId(), name: '', entries: [] }
  addresses.value = item?.entries.join('\n') ?? ''
  listBaseline.value = listDraft(list.value)
}
function ruleDraft(rule: Rule | undefined) {
  return rule ? JSON.stringify(rule) : ''
}
function listDraft(item: List | undefined) {
  return item ? JSON.stringify({ item, addresses: addresses.value }) : ''
}
const dirty = computed(
  () =>
    (edit.value !== undefined && ruleDraft(edit.value) !== editBaseline.value) ||
    (list.value !== undefined && listDraft(list.value) !== listBaseline.value)
)
useDirtyGuard(dirty)
function condition(): Match {
  return { field: 'path', op: 'prefix', value: '', name: '' }
}
function operators(f: string) {
  const options = ['is', 'not']
  if (!['ip', 'list', 'country', 'asn'].includes(f)) options.push('prefix', 'contains')
  if (['ip', 'country', 'asn', 'header', 'agent', 'query'].includes(f)) options.push('missing')
  return options
}
function scope(r: Rule) {
  if (!r.resource) return props.resource ? tr('inherited') : tr('all')
  const item = data.value?.resources.find((x) => x.id === r.resource)
  return r.host || (item?.name || r.resource) + (r.port ? ' / ' + r.port : '')
}
async function publish(rule?: Rule, group?: List, remove = '') {
  if (!data.value || loading.value || !allowed.value || action.pending.value) return
  if ((rule && (invalidSkip.value || conflict.value)) || (remove && referencedBy.value.has(remove)))
    return
  const request = generation
  const submittedEdit = edit.value
  const submittedEditDraft = ruleDraft(edit.value)
  const submittedList = list.value
  const submittedListDraft = listDraft(list.value)
  const submittedRule = rule ? (JSON.parse(JSON.stringify(rule)) as Rule) : undefined
  if (submittedRule?.priority === 1000) delete submittedRule.priority
  if (submittedRule?.countBy === 'ip') delete submittedRule.countBy
  if (submittedRule?.mitigationSeconds === 0) delete submittedRule.mitigationSeconds
  if (submittedRule?.action === 'log') submittedRule.simulate = false
  const submittedGroup = group ? (JSON.parse(JSON.stringify(group)) as List) : undefined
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
</script>
<template>
  <section class="card security">
    <p v-if="!allowed">{{ tr('admin') }}</p>
    <template v-else>
      <div class="row">
        <UiButton
          v-for="key in tabs"
          :key="key"
          :aria-pressed="key === tab"
          :disabled="action.pending.value"
          @click="changeTab(key)"
          >{{ tr(key) }}</UiButton
        >
        <span class="grow" />
        <UiSelect
          v-if="current?.hosts.length && !edit && !list"
          v-model="selectedHost"
          :aria-label="tr('host')"
          :disabled="action.pending.value"
        >
          <option value="">{{ tr('host') }} / {{ tr('any') }}</option>
          <option v-for="h in current.hosts" :key="h">{{ h }}</option>
        </UiSelect>
        <UiButton
          v-if="!edit && !list"
          :disabled="loading || action.pending.value"
          @click="refresh"
          >{{ tr('refresh') }}</UiButton
        >
        <UiButton
          v-if="
            data &&
            !loading &&
            !action.pending.value &&
            !failed &&
            tab !== 'events' &&
            tab !== 'analytics' &&
            !edit &&
            !list
          "
          variant="primary"
          @click="tab === 'lists' ? editList() : start()"
          >+ {{ tr(tab === 'lists' ? 'newList' : 'new') }}</UiButton
        >
      </div>
      <p v-if="failed" role="alert">{{ tr('failed') }}</p>
      <UiSkeleton v-else-if="loading" :lines="4" :label="tr('loading')" />
      <template v-else-if="data">
        <div
          v-if="!edit && !list && (tab === 'firewall' || tab === 'limits')"
          class="path-templates"
        >
          <div class="row">
            <span class="muted">{{ tr('templates') }}</span>
            <UiButton
              v-for="key in tab === 'limits' ? ['login'] : ['sensitive', 'adminPath']"
              :key="key"
              size="sm"
              :disabled="action.pending.value"
              @click="template(key)"
              >{{ tr(key) }}</UiButton
            >
          </div>
          <p class="muted path-warning" role="note">{{ tr('pathWarning') }}</p>
        </div>
        <form v-if="edit" @submit.prevent="publish(edit)">
          <div class="row">
            <label
              >{{ tr('name')
              }}<input
                v-model.trim="edit.name"
                required
                maxlength="80"
                :disabled="action.pending.value"
            /></label>
            <label v-if="!resource"
              >{{ tr('scope')
              }}<UiSelect
                v-model="edit.resource"
                :disabled="action.pending.value"
                @change="resetScope(edit)"
              >
                <option value="">{{ tr('all') }}</option>
                <option v-for="x in data.resources" :key="x.id" :value="x.id"
                  >{{ x.kind }} / {{ x.name }} / {{ x.cell }}</option
                >
              </UiSelect></label
            >
            <label v-if="target?.hosts.length && !edit.port"
              >{{ tr('host')
              }}<UiSelect v-model="edit.host" :disabled="action.pending.value"
                ><option value="">{{ tr('any') }}</option
                ><option v-for="h in target.hosts" :key="h">{{ h }}</option></UiSelect
              ></label
            >
            <label v-if="target?.ports.length && !edit.host"
              >{{ tr('port')
              }}<UiSelect v-model="edit.port" :disabled="action.pending.value"
                ><option value="">{{ tr('any') }}</option
                ><option v-for="p in target.ports" :key="p">{{ p }}</option></UiSelect
              ></label
            >
          </div>
          <div v-for="(group, i) in edit.groups" :key="rowKey(group)" class="group">
            <strong v-if="i">{{ tr('or') }}</strong>
            <div v-for="(m, j) in group" :key="rowKey(m)" class="row">
              <span v-if="j">{{ tr('and') }}</span>
              <UiSelect
                v-model="m.field"
                :aria-label="tr('field')"
                :disabled="action.pending.value"
                @change="resetMatch(m)"
                ><option v-for="f in fields" :key="f" :value="f">{{ tr(f) }}</option></UiSelect
              >
              <input
                v-if="m.field === 'header'"
                v-model="m.name"
                required
                :placeholder="tr('header')"
                :aria-label="tr('header')"
                :disabled="action.pending.value"
              />
              <UiSelect
                v-model="m.op"
                :aria-label="tr('operator')"
                :disabled="action.pending.value"
                @change="m.value = ''"
                ><option v-for="op in operators(m.field)" :key="op" :value="op">{{
                  tr(op)
                }}</option></UiSelect
              >
              <UiSelect
                v-if="m.field === 'list'"
                v-model="m.value"
                required
                :aria-label="tr('list')"
                :disabled="action.pending.value"
                ><option disabled value="">{{ tr('list') }}</option
                ><option v-for="l in data.lists" :key="l.id" :value="l.id">{{
                  l.name
                }}</option></UiSelect
              >
              <input
                v-else-if="m.op !== 'missing'"
                v-model="m.value"
                required
                maxlength="256"
                :aria-label="tr('value')"
                :disabled="action.pending.value"
                :placeholder="
                  m.field === 'country' ? 'US' : m.field === 'asn' ? '13335' : tr('value')
                "
              />
              <UiButton
                type="button"
                :aria-label="tr('remove')"
                :disabled="action.pending.value"
                @click="removeMatch(edit, i, j)"
                >&#215;</UiButton
              >
            </div>
            <UiButton
              v-if="group.length < 8"
              size="sm"
              type="button"
              :disabled="action.pending.value"
              @click="group.push(condition())"
              >+ {{ tr('and') }}</UiButton
            >
          </div>
          <div class="row"
            ><strong v-if="!edit.groups.length">{{ tr('every') }}</strong>
            <UiButton
              v-if="edit.groups.length < 8"
              size="sm"
              type="button"
              :disabled="action.pending.value"
              @click="edit.groups.push([condition()])"
              >+ {{ tr(edit.groups.length ? 'or' : 'field') }}</UiButton
            ></div
          >
          <p v-if="editsPathOrQuery" class="muted path-warning" role="note">
            {{ tr('pathWarning') }}
          </p>
          <div class="row">
            <template v-if="edit.action === 'limit'">
              <label
                >{{ tr('rate')
                }}<input
                  v-model.number="edit.rate"
                  required
                  type="number"
                  min="1"
                  max="1000000"
                  :disabled="action.pending.value"
              /></label>
              <label
                >{{ tr('period')
                }}<input
                  v-model.number="edit.period"
                  required
                  type="number"
                  min="1"
                  max="86400"
                  :disabled="action.pending.value"
              /></label>
              <label
                >{{ tr('burst')
                }}<input
                  v-model.number="edit.burst"
                  required
                  type="number"
                  min="1"
                  max="1000000"
                  :disabled="action.pending.value"
              /></label>
              <label
                >{{ tr('countBy')
                }}<UiSelect
                  v-model="edit.countBy"
                  :aria-label="tr('countBy')"
                  :disabled="action.pending.value"
                  ><option
                    v-for="key in ['ip', 'ipHost', 'ipPath', 'ipHostPath', 'identity']"
                    :key="key"
                    :value="key"
                    >{{ key === 'ip' ? 'IP' : tr(key) }}</option
                  ></UiSelect
                ></label
              >
              <label
                >{{ tr('mitigation')
                }}<input
                  v-model.number="edit.mitigationSeconds"
                  type="number"
                  required
                  min="0"
                  max="86400"
                  :disabled="action.pending.value"
              /></label>
              <span v-if="edit.countBy === 'identity'" class="muted">{{ tr('identityHint') }}</span>
            </template>
            <label v-else
              >{{ tr('action')
              }}<UiSelect
                v-model="edit.action"
                :aria-label="tr('action')"
                @change="changeAction(edit)"
                :disabled="action.pending.value"
                ><option value="block">{{ tr('block') }}</option
                ><option value="log">{{ tr('log') }}</option
                ><option value="skip">{{ tr('skip') }}</option></UiSelect
              ></label
            >
            <label
              >{{ tr('priority')
              }}<input
                v-model.number="edit.priority"
                @change="pruneTargets"
                type="number"
                required
                min="0"
                max="10000"
                :disabled="action.pending.value"
            /></label>
            <label v-if="edit.action !== 'log'"
              ><input v-model="edit.simulate" type="checkbox" :disabled="action.pending.value" />
              {{ tr('simulate') }}</label
            >
            <label
              ><input v-model="edit.enabled" type="checkbox" :disabled="action.pending.value" />
              {{ tr('enabled') }}</label
            >
          </div>
          <p v-if="conflict" role="alert">{{
            edgeMessage('skipConflict', { name: conflict.name })
          }}</p>
          <fieldset v-if="edit.action === 'skip'" class="group" :disabled="action.pending.value">
            <legend>{{ tr('targets') }}</legend>
            <label v-for="r in candidates" :key="r.id"
              ><input v-model="edit.skipRules" type="checkbox" :value="r.id" />{{ r.name }} ·
              {{ tr(r.action) }} · {{ scope(r)
              }}<span v-if="!r.enabled" class="muted">{{ tr('disabled') }}</span></label
            >
            <span v-if="invalidSkip" class="muted">{{ tr('skipHint') }}</span>
          </fieldset>
          <div class="row"
            ><UiButton
              type="submit"
              variant="primary"
              :disabled="action.pending.value || invalidSkip || !!conflict"
              >{{ tr('save') }}</UiButton
            ><UiButton type="button" :disabled="action.pending.value" @click="close">{{
              tr('cancel')
            }}</UiButton></div
          >
        </form>
        <form v-else-if="list" @submit.prevent="saveList">
          <label
            >{{ tr('name')
            }}<input
              v-model.trim="list.name"
              maxlength="80"
              required
              :disabled="action.pending.value"
          /></label>
          <label
            >{{ tr('ip')
            }}<textarea
              v-model="addresses"
              required
              rows="6"
              placeholder="192.0.2.0/24"
              :disabled="action.pending.value"
            />
          </label>
          <div class="row"
            ><UiButton type="submit" variant="primary" :disabled="action.pending.value">{{
              tr('save')
            }}</UiButton
            ><UiButton type="button" :disabled="action.pending.value" @click="close">{{
              tr('cancel')
            }}</UiButton></div
          >
        </form>
        <template v-else-if="tab === 'analytics'">
          <div class="row"
            ><UiButton
              v-for="period in ['24h', '7d']"
              :key="period"
              size="sm"
              :aria-pressed="period === windowSize"
              :disabled="loading"
              @click="windowSize = period"
              >{{ tr(period) }}</UiButton
            ></div
          >
          <EdgeAnalytics
            :rows="data.analytics ?? []"
            :rules="data.rules"
            :hours="windowSize === '24h' ? 24 : 168"
          />
        </template>
        <template v-else-if="tab === 'events'">
          <p v-if="!events.length" class="muted">{{ tr('empty') }}</p>
          <div v-for="(e, i) in events" :key="i" class="row line">
            <span class="muted">{{ fmtTime(e.time) }}</span>
            <strong>{{ data.rules.find((r) => r.id === e.rule)?.name || e.rule }}</strong>
            <span class="grow">{{ e.host }}</span><span
              >{{ e.country }} {{ e.asn ? 'AS' + e.asn : '' }}</span
            >
            <UiBadge tone="neu"
              >{{ e.simulate ? tr('simulate') + ' / ' : '' }}{{ tr(e.action) }}</UiBadge
            >
          </div>
        </template>
        <template v-else>
          <p v-if="!(tab === 'lists' ? data.lists : rules).length" class="muted">{{
            tr('empty')
          }}</p>
          <div v-for="item in tab === 'lists' ? data.lists : rules" :key="item.id" class="row line">
            <strong class="grow">{{ item.name }}</strong>
            <template v-if="'action' in item">
              <span>{{ scope(item) }}</span><span
                >{{ tr('order') }} {{ item.priority ?? 1000 }}</span
              >
              <span v-if="item.action === 'limit'"
                >{{ item.countBy && item.countBy !== 'ip' ? tr(item.countBy) : 'IP'
                }}<template v-if="item.mitigationSeconds">
                  · {{ tr('penalty') }}
                  {{ formatDuration(item.mitigationSeconds * 1000) }}</template
                ></span
              >
              <span>{{
                item.action === 'limit'
                  ? item.rate + ' / ' + formatDuration(item.period * 1000)
                  : tr(item.action)
              }}</span>
              <UiBadge :tone="item.enabled && !item.simulate ? 'ok' : 'neu'">{{
                tr(
                  !item.enabled
                    ? 'disabled'
                    : item.simulate && item.action !== 'log'
                      ? 'simulate'
                      : 'enabled'
                )
              }}</UiBadge>
            </template>
            <span v-else>{{ item.entries.length }} {{ tr('ip') }}</span>
            <template v-if="!resource || ('resource' in item && item.resource === resource)">
              <template v-if="removing === item.id">
                <UiButton
                  size="sm"
                  :disabled="action.pending.value"
                  @click="publish(undefined, undefined, item.id)"
                  >{{ tr('confirm') }}</UiButton><UiButton
                  size="sm"
                  :disabled="action.pending.value"
                  @click="cancelRemove"
                  >{{ tr('cancel') }}</UiButton
                >
              </template>
              <template v-else>
                <UiButton
                  size="sm"
                  :disabled="action.pending.value"
                  @click="'action' in item ? start(item) : editList(item)"
                  >{{ tr('edit') }}</UiButton
                >
                <span v-if="referencedBy.has(item.id)" class="muted">{{
                  edgeMessage('referencedBy', { name: referencedBy.get(item.id)!.join(', ') })
                }}</span>
                <UiButton
                  v-else
                  size="sm"
                  :disabled="action.pending.value"
                  @click="armRemove(item.id)"
                  >{{ tr('remove') }}</UiButton
                >
              </template>
            </template>
          </div>
        </template>
      </template>
      <p v-if="action.error.value" role="alert">{{ action.error.value }}</p>
    </template>
  </section>
</template>
<style scoped>
.security {
  padding: 18px;
  display: grid;
  gap: 16px;
  font-size: 13px;
  min-width: 0;
}
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
.line {
  padding-top: 14px;
  border-top: 1px solid var(--b1);
  overflow-wrap: anywhere;
}
.grow {
  flex: 1;
}
.path-templates {
  display: grid;
  gap: 8px;
}
.path-warning {
  margin: 0;
}
[aria-pressed='true'] {
  font-weight: 650;
  text-decoration: underline;
  text-underline-offset: 6px;
}
form,
.group {
  display: grid;
  gap: 14px;
}
.group {
  padding: 12px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  justify-items: start;
}
label {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
/* Fields take their look and 32px height from form-controls.css and UiSelect,
   so they line up with each other and with the buttons beside them. */
input[type='number'] {
  width: 90px;
}
textarea {
  width: 100%;
  font-family: monospace;
}
</style>
