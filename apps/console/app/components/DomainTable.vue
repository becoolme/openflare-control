<script setup lang="ts">
import I18nText from '~/components/I18nText.vue'
/**
 * Shared hostname/domain table for Workers and standalone apps. The page or
 * wrapper owns fetching, validation and mutations; this component renders the
 * resource-agnostic rows, TLS lifecycle, TXT verification panel and Domain
 * Connect offer, with capability flags selecting Worker or app presentation.
 */
import { computed, ref, useId } from 'vue'
import CloudflareDnsResult from './CloudflareDnsResult.vue'
import UiBadge from './ui/Badge.vue'
import UiButton from './ui/Button.vue'
import UiIconButton from './ui/IconButton.vue'
import UiSkeleton from './ui/Skeleton.vue'
import type { DnsProgress } from '~/composables/useCloudflareDns'
import { useI18n } from '~/composables/useI18n'
import type { DomainConnectState, DomainRow } from '~/utils/hostnames'
import {
  domainConnectApplyUrl,
  domainConnectFallback,
  hostnameTone,
  isRoutedHostname,
  tlsStateView,
  workerUrl,
} from '~/utils/hostnames'

const props = withDefaults(
  defineProps<{
    variant?: 'worker' | 'app'
    rows: DomainRow[]
    defaultHostname?: string | null
    dnsStates?: ReadonlyMap<string, DnsProgress>
    domainConnect?: Record<string, DomainConnectState>
    error?: string | null
    errors?: Record<string, string | null>
    pending?: boolean
    loading?: boolean
    tlsPending?: string | null
    verifyingHost?: string | null
    securityHref?: (hostname: string) => string | null | undefined
    copyRecord?: (value: string) => Promise<unknown> | unknown
    showAddInput?: boolean
    hideEmpty?: boolean
  }>(),
  { variant: 'worker', pending: false, loading: false, showAddInput: true, hideEmpty: false }
)
const emit = defineEmits<{
  routing: [hostname: string, enabled: boolean]
  verify: [hostname: string]
  renew: [hostname: string]
  tlsCheck: [hostname: string]
  add: []
  remove: [hostname: string]
  copy: [hostname: string]
}>()
const { t } = useI18n()
const draft = defineModel<string>('draft', { default: '' })
const isApp = computed(() => props.variant === 'app')
const columnCount = computed(() => (isApp.value ? 3 : 4))
const copied = ref<string | null>(null)
const hostnameInputId = `domain-input-${useId()}`
const hostnameErrorId = `domain-error-${useId()}`
const confirmRemove = ref<string | null>(null)

async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value)
    copied.value = value
    setTimeout(() => {
      if (copied.value === value) copied.value = null
    }, 1500)
  } catch {
    /* clipboard unavailable — value stays selectable */
  }
}
async function copyRecordValue(value: string) {
  if (props.copyRecord) await props.copyRecord(value)
  else await copyText(value)
}
function isExpired(row: DomainRow) {
  return !!row.verificationExpiresAt && new Date(row.verificationExpiresAt).getTime() < Date.now()
}
function isLinkable(row: DomainRow) {
  return isApp.value ? true : isRoutedHostname(row)
}
function showTls(row: DomainRow) {
  if (row.showTls !== undefined) return row.showTls
  return row.kind === 'CUSTOM' && !row.verificationToken && !!row.verifiedAt
}
function showVerification(row: DomainRow) {
  return !!row.verificationToken && (isApp.value || row.kind === 'CUSTOM')
}
function verificationName(row: DomainRow) {
  return row.verificationName ?? `_openflare.${row.hostname}`
}
function kindLabel(row: DomainRow) {
  const key = 'domainKind.' + row.kind
  const translated = t(key)
  return translated === key ? row.kind : translated
}
function statusLabel(row: DomainRow) {
  if (isApp.value) {
    const key = 'appDomains.status.' + (row.status ?? '').toLowerCase()
    const translated = t(key)
    return translated === key ? (row.status ?? '').toLowerCase() : translated
  }
  if (row.routeEnabled === false) return t('domainStatus.DISABLED')
  const key = 'domainStatus.' + row.status
  const translated = t(key)
  return translated === key ? row.status : translated
}
function statusTone(row: DomainRow): 'ok' | 'warn' | 'err' | 'info' | 'neu' {
  if (isApp.value) {
    return row.status === 'VERIFIED' || row.status === 'ACTIVE'
      ? 'ok'
      : row.status === 'PENDING'
        ? 'warn'
        : 'neu'
  }
  return row.routeEnabled === false ? 'neu' : hostnameTone(row.status)
}
function tlsView(row: DomainRow) {
  return tlsStateView(row, { t })
}
function domainConnectState(row: DomainRow) {
  return props.domainConnect?.[row.hostname]
}
function domainConnectHref(row: DomainRow) {
  return domainConnectApplyUrl(domainConnectState(row))
}
function domainConnectNote(row: DomainRow) {
  return domainConnectFallback(domainConnectState(row), t)
}
function domainConnectProvider(row: DomainRow) {
  const state = domainConnectState(row)
  return state && state !== 'loading' ? (state.providerName ?? null) : null
}
function confirmRemoval(hostname: string) {
  confirmRemove.value = null
  emit('remove', hostname)
}
const hasUnlistedDefault = computed(
  () =>
    !isApp.value &&
    !!props.defaultHostname &&
    !props.rows.some((row) => row.hostname === props.defaultHostname)
)
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <template v-if="isApp">
        <span class="sec-t" style="font-size: 14px">{{ t('appDomains.title') }}</span>
        <span class="muted" style="font-size: 12px; margin-left: 8px">{{
          t('appDomains.subtitle')
        }}</span>
      </template>
      <template v-else>
        <span class="sec-t" style="font-size: 14px">{{ t('worker.hostnames.title') }}</span>
        <span class="mono dim" style="font-size: 12px; margin-left: 8px">{{ rows.length }}</span>
      </template>
    </div>
    <table class="tbl">
      <tbody>
        <tr v-if="loading">
          <td :colspan="columnCount" class="muted" style="padding: 14px 16px">
            <UiSkeleton :lines="1" :label="t('appDomains.loading')" />
          </td>
        </tr>
        <tr v-else-if="!rows.length && !hideEmpty">
          <td :colspan="columnCount" class="muted" style="padding: 14px 16px">
            <template v-if="isApp">
              <UiBadge tone="neu">{{ t('apps.internal') }}</UiBadge>
              {{ t('appDomains.empty') }}
            </template>
            <template v-else>{{ t('overview.noHostnames') }}</template>
          </td>
        </tr>
      </tbody>
      <tbody v-for="row in rows" :key="row.hostname" class="tbl-grp">
        <tr :data-domain="row.hostname">
          <td class="mono">
            <div style="display: flex; align-items: center; gap: 6px">
              <span v-if="!isLinkable(row)">{{ row.hostname }}</span>
              <a
                v-else
                :href="workerUrl(row.hostname)"
                target="_blank"
                rel="noopener"
                style="color: inherit"
                >{{ row.hostname }}</a
              >
              <UiBadge v-if="isApp && row.status" :tone="statusTone(row)">{{
                statusLabel(row)
              }}</UiBadge>
              <UiIconButton
                v-if="!isApp && isLinkable(row)"
                icon="copy"
                :size="12"
                :label="t('worker.hostnames.copyUrlAria', { hostname: row.hostname })"
                style="width: 22px; height: 22px"
                @click="emit('copy', row.hostname)"
              />
              <NuxtLink
                v-if="securityHref?.(row.hostname)"
                class="lnk sm"
                :to="securityHref(row.hostname)!"
                >{{ t('nav.Security') }}</NuxtLink
              >
            </div>
            <div v-if="showTls(row)" class="sm tls-cell">
              <div class="tls-line">
                <template v-if="!isApp && row.verifiedAt">
                  <span>{{ t('worker.hostnames.dnsVerified') }}</span>
                  <span class="dim">·</span>
                </template>
                <span class="tls-state" :class="`tls-${tlsView(row).tone}`">{{
                  tlsView(row).label
                }}</span>
                <span v-if="tlsView(row).expiringSoon" class="dim">{{
                  t('worker.hostnames.renewalOverdue')
                }}</span>
                <span v-if="tlsView(row).actionRequired" class="tls-action">{{
                  t('worker.hostnames.actionRequired')
                }}</span>
                <span v-if="tlsView(row).nextRetryLabel" class="dim"
                  >· {{ tlsView(row).nextRetryLabel }}</span
                >
                <span v-if="tlsView(row).checkedAgo" class="dim"
                  >· {{ t('worker.hostnames.checked', { ago: tlsView(row).checkedAgo! })
                  }}<template v-if="tlsView(row).stale">
                    — {{ t('worker.hostnames.stale') }}</template
                  ></span
                >
                <button
                  type="button"
                  class="dns-copy tls-recheck"
                  :disabled="pending || tlsPending === row.hostname"
                  :title="t('worker.hostnames.tlsCheckTitle', { hostname: row.hostname })"
                  @click="emit('tlsCheck', row.hostname)"
                  >{{
                    tlsPending === row.hostname
                      ? t('common.checking')
                      : tlsView(row).actionRequired
                        ? t('worker.hostnames.retryNow')
                        : t('worker.hostnames.checkTls')
                  }}</button
                >
              </div>
              <div v-if="tlsView(row).detail" class="tls-detail">{{ tlsView(row).detail }}</div>
              <div v-if="tlsView(row).hint" class="tls-hint">{{ tlsView(row).hint }}</div>
            </div>
            <div
              v-else-if="!isApp && row.kind === 'CUSTOM' && !row.verificationToken"
              class="sm tls-cell"
            >
              <UiButton size="sm" :disabled="pending" @click="emit('renew', row.hostname)">{{
                t('worker.hostnames.verifyOwnership')
              }}</UiButton>
            </div>
          </td>
          <td v-if="!isApp" style="width: 100px">
            <UiBadge tone="neu">{{ kindLabel(row) }}</UiBadge>
          </td>
          <td v-if="!isApp" style="width: 110px">
            <UiBadge :tone="statusTone(row)" dot>{{ statusLabel(row) }}</UiBadge>
          </td>
          <td v-if="isApp" class="mono sm dim">→ {{ row.portName }}</td>
          <td style="text-align: right; white-space: nowrap">
            <template v-if="isApp">
              <UiButton
                v-if="row.verificationToken"
                variant="secondary"
                size="sm"
                :disabled="
                  pending ||
                  verifyingHost === row.hostname ||
                  dnsStates?.get(row.hostname)?.phase === 'checking'
                "
                @click="emit('verify', row.hostname)"
                >{{
                  verifyingHost === row.hostname ? t('common.checking') : t('appDomains.verify')
                }}</UiButton
              >
              <UiButton
                variant="secondary"
                size="sm"
                style="margin-left: 6px"
                @click="emit('remove', row.hostname)"
                >{{ t('worker.hostnames.remove') }}</UiButton
              >
            </template>
            <template v-else>
              <UiButton
                v-if="row.kind === 'MANAGED'"
                variant="secondary"
                size="sm"
                :disabled="pending"
                @click="emit('routing', row.hostname, row.routeEnabled === false)"
              >
                {{ row.routeEnabled === false ? t('common.enable') : t('common.disable') }}
              </UiButton>
              <UiButton
                v-else
                variant="secondary"
                size="sm"
                :disabled="pending"
                @click="confirmRemove = row.hostname"
                >{{ t('worker.hostnames.remove') }}</UiButton
              >
            </template>
          </td>
        </tr>
        <tr v-if="!isApp && confirmRemove === row.hostname" class="tbl-sub">
          <td :colspan="columnCount">
            <div
              class="dns-box"
              role="alertdialog"
              :aria-label="t('worker.hostnames.confirmRemoveAria', { hostname: row.hostname })"
            >
              <span>{{ t('worker.hostnames.confirmRemoveText', { hostname: row.hostname }) }}</span>
              <div class="dns-actions" style="margin-top: 8px">
                <UiButton
                  size="sm"
                  class="danger"
                  :disabled="pending"
                  :aria-label="t('worker.hostnames.confirmRemoveAria', { hostname: row.hostname })"
                  @click="confirmRemoval(row.hostname)"
                  >{{ t('common.confirmRemove') }}</UiButton
                >
                <UiButton size="sm" :disabled="pending" @click="confirmRemove = null">{{
                  t('common.cancel')
                }}</UiButton>
              </div>
            </div>
          </td>
        </tr>
        <tr v-if="errors?.[row.hostname]" class="tbl-sub">
          <td :colspan="columnCount">
            <p
              role="alert"
              class="host-error"
              :data-host-error="row.hostname"
              style="margin: 0; color: var(--err); font-size: 12.5px"
            >
              {{ errors?.[row.hostname] }}
            </p>
          </td>
        </tr>
        <tr v-if="showVerification(row)" class="tbl-sub" :data-verification="row.hostname">
          <td :colspan="columnCount" style="padding: 4px 16px 14px">
            <div class="dns-box">
              <div v-if="!isApp" class="dns-head">
                <strong>{{
                  t('worker.hostnames.connectTitle', { hostname: row.hostname })
                }}</strong>
                <UiBadge :tone="isExpired(row) ? 'err' : 'warn'" dot>{{
                  isExpired(row)
                    ? t('worker.hostnames.challengeExpired')
                    : t('worker.hostnames.awaitingDns')
                }}</UiBadge>
              </div>
              <CloudflareDnsResult :state="dnsStates?.get(row.hostname)">
                <p v-if="!isApp" class="dns-lead">
                  <I18nText keypath="worker.hostnames.dnsLead">
                    <template #verify
                      ><b>{{ t('worker.hostnames.verifyDns') }}</b></template
                    >
                  </I18nText>
                </p>
                <div v-else class="muted sm" style="margin-bottom: 6px">
                  {{ t('appDomains.dnsLead')
                  }}<template v-if="row.verificationExpiresAt">
                    {{
                      t('appDomains.validUntil', {
                        date: new Date(row.verificationExpiresAt).toLocaleString(),
                      })
                    }}</template
                  >
                </div>
                <p v-if="row.preemption" class="dns-lead" data-preemption>{{
                  t('worker.hostnames.preemption')
                }}</p>
                <div v-if="domainConnectState(row) === 'loading'" class="dc-state dim">{{
                  t('worker.hostnames.dcChecking')
                }}</div>
                <div v-else-if="domainConnectHref(row)" class="dc-offer">
                  <a
                    class="dc-link"
                    :href="domainConnectHref(row)!"
                    target="_blank"
                    rel="noopener noreferrer"
                    >{{ t('worker.hostnames.dcOffer')
                    }}<template v-if="domainConnectProvider(row)">
                      {{
                        t('worker.hostnames.dcAtProvider', {
                          provider: domainConnectProvider(row)!,
                        })
                      }}</template
                    ></a
                  >
                  <span class="dim">{{ t('worker.hostnames.dcOfferNote') }}</span>
                </div>
                <p v-else-if="domainConnectNote(row)" class="dc-fallback dim">{{
                  domainConnectNote(row)
                }}</p>
                <div v-if="isApp" class="dom-txt">
                  <span class="muted">{{ t('common.name') }}</span><span class="mono">{{
                    verificationName(row)
                  }}</span
                  ><UiIconButton
                    icon="copy"
                    :label="t('appDomains.copyName')"
                    @click="copyRecordValue(verificationName(row))"
                  />
                  <span class="muted">{{ t('worker.hostnames.value') }}</span><span class="mono">{{
                    row.verificationToken
                  }}</span
                  ><UiIconButton
                    icon="copy"
                    :label="t('appDomains.copyValue')"
                    @click="copyRecordValue(row.verificationToken!)"
                  />
                </div>
                <table v-else class="tbl dns-tbl">
                  <thead>
                    <tr>
                      <th style="width: 40px">{{ t('worker.hostnames.step') }}</th>
                      <th style="width: 70px">{{ t('worker.hostnames.type') }}</th>
                      <th>{{ t('common.name') }}</th>
                      <th>{{ t('worker.hostnames.value') }}</th>
                      <th>{{ t('worker.hostnames.purpose') }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>1</td>
                      <td><code>TXT</code></td>
                      <td>
                        <span class="dns-cell"
                          ><code>{{ verificationName(row) }}</code>
                          <button
                            type="button"
                            class="dns-copy"
                            :aria-label="
                              t('worker.hostnames.copyTxtNameAria', { hostname: row.hostname })
                            "
                            @click="copyText(verificationName(row))"
                            >{{
                              copied === verificationName(row)
                                ? t('common.copied')
                                : t('common.copy')
                            }}</button
                          ></span
                        >
                      </td>
                      <td>
                        <span class="dns-cell"
                          ><code>{{ row.verificationToken }}</code>
                          <button
                            type="button"
                            class="dns-copy"
                            :aria-label="
                              t('worker.hostnames.copyTxtValueAria', { hostname: row.hostname })
                            "
                            @click="copyText(row.verificationToken!)"
                            >{{
                              copied === row.verificationToken
                                ? t('common.copied')
                                : t('common.copy')
                            }}</button
                          ></span
                        >
                      </td>
                      <td class="dim"
                        >{{ t('worker.hostnames.provesOwnership') }}
                        <template v-if="row.verificationExpiresAt">{{
                          t('worker.hostnames.validUntil', {
                            date: new Date(row.verificationExpiresAt).toLocaleString(),
                          })
                        }}</template></td
                      >
                    </tr>
                    <tr>
                      <td>2</td>
                      <td><code>CNAME</code></td>
                      <td>
                        <span class="dns-cell"
                          ><code>{{ row.hostname }}</code>
                          <button
                            type="button"
                            class="dns-copy"
                            :aria-label="
                              t('worker.hostnames.copyCnameNameAria', { hostname: row.hostname })
                            "
                            @click="copyText(row.hostname)"
                            >{{
                              copied === row.hostname ? t('common.copied') : t('common.copy')
                            }}</button
                          ></span
                        >
                      </td>
                      <td>
                        <span v-if="defaultHostname" class="dns-cell"
                          ><code>{{ defaultHostname }}</code>
                          <button
                            type="button"
                            class="dns-copy"
                            :aria-label="
                              t('worker.hostnames.copyCnameTargetAria', { hostname: row.hostname })
                            "
                            @click="copyText(defaultHostname)"
                            >{{
                              copied === defaultHostname ? t('common.copied') : t('common.copy')
                            }}</button
                          ></span
                        >
                        <span v-else class="dim">{{
                          t('worker.hostnames.enableManagedFirst')
                        }}</span>
                      </td>
                      <td class="dim">{{ t('worker.hostnames.routesTraffic') }}</td>
                    </tr>
                  </tbody>
                </table>
                <ul v-if="!isApp" class="dns-notes">
                  <li>
                    <I18nText keypath="worker.hostnames.note1">
                      <template #zone><code>_openflare.api</code></template>
                      <template #domain><code>api.example.com</code></template>
                    </I18nText>
                  </li>
                  <li>{{ t('worker.hostnames.note2') }}</li>
                  <li>
                    <I18nText keypath="worker.hostnames.note3">
                      <template #mode
                        ><b>{{ t('worker.hostnames.dnsOnly') }}</b></template
                      >
                    </I18nText>
                  </li>
                  <li>
                    <I18nText keypath="worker.hostnames.note4">
                      <template #refresh
                        ><b>{{ t('worker.hostnames.refreshChallenge') }}</b></template
                      >
                    </I18nText>
                  </li>
                </ul>
              </CloudflareDnsResult>
              <div v-if="!isApp" class="dns-actions">
                <UiButton
                  size="sm"
                  variant="primary"
                  :disabled="pending || dnsStates?.get(row.hostname)?.phase === 'checking'"
                  @click="emit('verify', row.hostname)"
                  >{{ t('worker.hostnames.verifyDns') }}</UiButton
                >
                <UiButton size="sm" :disabled="pending" @click="emit('renew', row.hostname)">{{
                  t('worker.hostnames.refreshChallenge')
                }}</UiButton>
              </div>
            </div>
          </td>
        </tr>
      </tbody>
      <tbody v-if="!isApp">
        <tr v-if="hasUnlistedDefault">
          <td class="mono">{{ defaultHostname }}</td>
          <td
            ><UiBadge tone="neu">{{ t('domainKind.MANAGED') }}</UiBadge></td
          >
          <td>
            <UiBadge tone="neu" dot>{{ t('worker.hostnames.notAttached') }}</UiBadge>
          </td>
          <td style="text-align: right">
            <UiButton
              size="sm"
              :disabled="pending"
              @click="emit('routing', defaultHostname!, true)"
              >{{ t('common.enable') }}</UiButton
            >
          </td>
        </tr>
        <tr v-if="hasUnlistedDefault && errors?.[defaultHostname!]" class="tbl-sub">
          <td colspan="4">
            <p
              role="alert"
              class="host-error"
              :data-host-error="defaultHostname"
              style="margin: 0; color: var(--err); font-size: 12.5px"
            >
              {{ errors?.[defaultHostname!] }}
            </p>
          </td>
        </tr>
        <tr v-if="showAddInput">
          <td colspan="3">
            <input
              v-model="draft"
              :id="hostnameInputId"
              :aria-label="t('worker.hostnames.attachInputAria')"
              :aria-invalid="error ? 'true' : undefined"
              :aria-describedby="error ? hostnameErrorId : undefined"
              placeholder="api.example.com"
              style="width: 100%"
              class="mono"
              @keydown.enter="emit('add')"
            />
          </td>
          <td style="text-align: right">
            <UiButton variant="primary" size="sm" :disabled="pending" @click="emit('add')">{{
              t('worker.hostnames.attach')
            }}</UiButton>
          </td>
        </tr>
      </tbody>
      <tbody v-else>
        <slot name="rows" />
      </tbody>
    </table>
    <div
      v-if="error && !isApp"
      :id="hostnameErrorId"
      role="alert"
      style="
        padding: 10px 16px;
        border-top: 1px solid var(--b1);
        color: var(--err);
        font-size: 12.5px;
      "
      >{{ error }}</div
    >
    <slot name="footer" />
  </section>
</template>

<style scoped>
.tls-cell {
  white-space: normal;
}
.tls-line {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  margin-top: 4px;
}
.tls-state.tls-ok {
  color: var(--ok);
}
.tls-state.tls-warn {
  color: var(--warn);
}
.tls-state.tls-err {
  color: var(--err);
}
.tls-state.tls-neu {
  color: var(--t4);
}
.tls-action {
  color: var(--err);
  font-weight: 600;
}
.tls-recheck {
  margin-left: 4px;
}
.tls-recheck:disabled {
  opacity: 0.5;
  cursor: default;
}
.tls-detail {
  margin-top: 2px;
  color: var(--t4);
  overflow-wrap: anywhere;
}
.tls-hint {
  margin-top: 2px;
  color: var(--t3);
  font-family: inherit;
  overflow-wrap: anywhere;
}
.dns-box {
  border: 1px solid var(--b1);
  border-radius: 8px;
  padding: 12px 14px;
}
.dns-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 13px;
}
.dns-lead {
  margin: 6px 0 10px;
  font-size: 12.5px;
  opacity: 0.8;
}
.dc-state {
  margin: 0 0 10px;
  font-size: 12px;
}
.dc-offer {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin: 0 0 12px;
  font-size: 12px;
}
.dc-link {
  display: inline-flex;
  align-items: center;
  padding: 5px 10px;
  border: 1px solid var(--accent);
  border-radius: 6px;
  color: var(--accent);
  font-weight: 600;
  text-decoration: none;
  background: var(--accent-soft);
}
.dc-link:hover {
  color: var(--on-accent);
  background: var(--accent);
}
.dc-fallback {
  margin: 0 0 12px;
  font-size: 12px;
}
.dns-tbl {
  width: 100%;
  font-size: 12.5px;
}
.dns-tbl th {
  text-align: left;
  font-weight: 600;
  font-size: 11.5px;
  opacity: 0.7;
}
.dns-tbl code {
  overflow-wrap: anywhere;
}
.dns-cell {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dns-copy {
  font-size: 11px;
  padding: 1px 6px;
  border: 1px solid var(--b1);
  border-radius: 4px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.dns-notes {
  margin: 10px 0;
  padding-left: 18px;
  font-size: 12px;
  opacity: 0.8;
  display: grid;
  gap: 3px;
}
.dns-actions {
  display: flex;
  gap: 8px;
}
.dom-txt {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 6px 12px;
  align-items: center;
  font-size: 12.5px;
}
.dom-txt .mono {
  overflow-wrap: anywhere;
}
.host-error {
  color: var(--err);
  font-size: 12px;
}
</style>
