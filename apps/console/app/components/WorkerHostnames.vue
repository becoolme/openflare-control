<script setup lang="ts">
/**
 * Hostname manager for the worker settings page: canonical URL per row
 * (copy + open), kind and lifecycle status, attach/remove. Purely
 * presentational — the page owns validation, mutations and the inline
 * error text, so this stays mountable without Nuxt composables.
 */
import { ref } from 'vue'
import { useI18n } from '~/composables/useI18n'
import type {
  DomainConnectState,
  RelativeAgePart,
  RelativeDeadlinePart,
  WorkerHostname,
} from '~/utils/hostnames'
import {
  domainConnectApplyUrl,
  domainConnectFallbackReason,
  hostnameTone,
  isRoutedHostname,
  relativeAgeParts,
  relativeDeadlineParts,
  tlsStateView,
  workerUrl,
} from '~/utils/hostnames'

const props = defineProps<{
  defaultHostname?: string | null
  hostnames: WorkerHostname[]
  /** Per-hostname Domain Connect detection state, keyed by hostname. */
  domainConnect?: Record<string, DomainConnectState>
  /** Inline mutation/validation error — conflicts must not hide in a toast. */
  error: string | null
  /** Per-hostname action errors, keyed by hostname — rendered in that hostname's row. */
  errors?: Record<string, string | null>
  pending: boolean
}>()
const draft = defineModel<string>('draft', { required: true })
const { t } = useI18n()
const copied = ref<string | null>(null)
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
function isExpired(h: WorkerHostname) {
  return !!h.verificationExpiresAt && new Date(h.verificationExpiresAt).getTime() < Date.now()
}
const emit = defineEmits<{
  routing: [hostname: string, enabled: boolean]
  verify: [hostname: string]
  renew: [hostname: string]
  tlsCheck: [hostname: string]
  add: []
  remove: [hostname: string]
  copy: [hostname: string]
}>()

function tlsView(h: WorkerHostname) {
  return tlsStateView(h)
}
function tlsLabel(view: ReturnType<typeof tlsView>) {
  if (view.state === 'untested') return t('workerHostnames.tls.untested')
  if (view.state === 'pending') return t('workerHostnames.tls.pending')
  if (view.state === 'active') return t('workerHostnames.tls.active')
  return t('workerHostnames.tls.failed')
}
function tlsDetail(view: ReturnType<typeof tlsView>) {
  if (view.certExpiry) {
    return view.certExpiry.renewalOverdue
      ? t('workerHostnames.tls.certExpiresOverdue', { date: view.certExpiry.date })
      : t('workerHostnames.tls.certExpires', { date: view.certExpiry.date })
  }
  return view.detail ?? ''
}
function tlsHint(h: WorkerHostname, view: ReturnType<typeof tlsView>) {
  if (view.state === 'active' && view.expiringSoon)
    return t('workerHostnames.tls.hintRenewalOverdue')
  const pending = h.tlsStatus === 'PENDING'
  switch (h.tlsErrorKind) {
    case 'dns':
      return pending ? t('workerHostnames.tls.hintDnsPending') : t('workerHostnames.tls.hintDns')
    case 'connect':
    case 'timeout':
      return pending
        ? t('workerHostnames.tls.hintConnectPending')
        : t('workerHostnames.tls.hintConnect')
    case 'no-cert':
      return pending
        ? t('workerHostnames.tls.hintNoCertPending')
        : t('workerHostnames.tls.hintNoCert')
    case 'cert-expired':
      return t('workerHostnames.tls.hintCertExpired')
    case 'cert-mismatch':
      return t('workerHostnames.tls.hintCertMismatch')
    case 'cert-untrusted':
      return t('workerHostnames.tls.hintCertUntrusted')
    case 'tls':
      return t('workerHostnames.tls.hintTls')
    case 'blocked':
      return t('workerHostnames.tls.hintBlocked')
    default:
      return ''
  }
}
function compactAge(value: RelativeAgePart) {
  if (value.kind === 'justNow') return t('workerHostnames.time.justNow')
  return t('workerHostnames.time.ago.' + value.unit, { count: value.count })
}
function compactDeadline(value: RelativeDeadlinePart) {
  if (value.kind === 'dueNow') return t('workerHostnames.time.retryDueNow')
  return t('workerHostnames.time.retryIn.' + value.unit, { count: value.count })
}
function domainConnectState(h: WorkerHostname) {
  return props.domainConnect?.[h.hostname]
}
function domainConnectHref(h: WorkerHostname) {
  return domainConnectApplyUrl(domainConnectState(h))
}
function domainConnectNote(h: WorkerHostname) {
  const state = domainConnectState(h)
  const reason = domainConnectFallbackReason(state)
  if (!reason) return null
  switch (reason) {
    case 'no_domain_connect':
      return t('workerHostnames.domainConnect.noProvider')
    case 'template_not_supported':
      return t('workerHostnames.domainConnect.noTemplate')
    case 'no_synchronous_flow':
      return t('workerHostnames.domainConnect.noSyncFlow')
    case 'apex_not_supported':
      return t('workerHostnames.domainConnect.apexUnsupported')
    case 'unavailable':
      return t('workerHostnames.domainConnect.unavailable')
    default:
      return null
  }
}
function domainConnectProvider(h: WorkerHostname) {
  const state = domainConnectState(h)
  return state && state !== 'loading' ? (state.providerName ?? null) : null
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <span class="sec-t" style="font-size: 14px">{{ t('workerHostnames.title') }}</span>
      <span class="mono dim" style="font-size: 12px; margin-left: 8px">{{ hostnames.length }}</span>
    </div>
    <table class="tbl">
      <tbody>
        <tr v-if="hostnames.length === 0">
          <td class="muted" style="padding: 14px 16px">{{ t('workerHostnames.empty') }}</td>
        </tr>
      </tbody>
      <tbody v-for="h in hostnames" :key="h.hostname" class="tbl-grp">
        <tr>
          <td class="mono">
            <div style="display: flex; align-items: center; gap: 6px">
              <span v-if="!isRoutedHostname(h)">{{ h.hostname }}</span>
              <a
                v-else
                :href="workerUrl(h.hostname)"
                target="_blank"
                rel="noopener"
                style="color: inherit"
                >{{ h.hostname }}</a
              >
              <UiIconButton
                v-if="isRoutedHostname(h)"
                icon="copy"
                :size="12"
                :label="t('workerHostnames.copyUrl', { hostname: h.hostname })"
                style="width: 22px; height: 22px"
                @click="emit('copy', h.hostname)"
              />
            </div>
            <div v-if="h.kind === 'CUSTOM' && !h.verificationToken" class="sm tls-cell">
              <template v-if="h.verifiedAt">
                <div class="tls-line">
                  <span>{{ t('workerHostnames.dnsVerified') }}</span>
                  <span class="dim">·</span>
                  <span class="tls-state" :class="`tls-${tlsView(h).tone}`">{{
                    tlsLabel(tlsView(h))
                  }}</span>
                  <span v-if="tlsView(h).expiringSoon" class="dim"
                    >({{ t('workerHostnames.renewalOverdue') }})</span
                  >
                  <span v-if="tlsView(h).actionRequired" class="tls-action">{{
                    t('workerHostnames.actionRequired')
                  }}</span>
                  <span v-if="h.tlsNextRetryAt" class="dim"
                    >· {{ compactDeadline(relativeDeadlineParts(h.tlsNextRetryAt)) }}</span
                  >
                  <span v-if="h.tlsCheckedAt" class="dim"
                    >·
                    {{
                      t('workerHostnames.checked', {
                        age: compactAge(relativeAgeParts(h.tlsCheckedAt)),
                      })
                    }}<template v-if="tlsView(h).stale">
                      — {{ t('workerHostnames.stale') }}</template
                    ></span
                  >
                  <button
                    type="button"
                    class="dns-copy tls-recheck"
                    :disabled="pending"
                    :title="t('workerHostnames.probeTitle', { hostname: h.hostname })"
                    @click="emit('tlsCheck', h.hostname)"
                    >{{
                      tlsView(h).actionRequired
                        ? t('workerHostnames.retryNow')
                        : t('workerHostnames.checkTls')
                    }}</button
                  >
                </div>
                <div v-if="tlsView(h).detail" class="tls-detail">{{ tlsDetail(tlsView(h)) }}</div>
                <div v-if="tlsView(h).hint" class="tls-hint">{{ tlsHint(h, tlsView(h)) }}</div>
              </template>
              <UiButton v-else size="sm" :disabled="pending" @click="emit('renew', h.hostname)">{{
                t('workerHostnames.verifyOwnership')
              }}</UiButton>
            </div>
          </td>
          <td style="width: 100px"
            ><UiBadge tone="neu">{{ h.kind }}</UiBadge></td
          >
          <td style="width: 110px"
            ><UiBadge :tone="h.routeEnabled === false ? 'neu' : hostnameTone(h.status)" dot>{{
              h.routeEnabled === false ? t('workerHostnames.disabled') : h.status
            }}</UiBadge></td
          >
          <td style="text-align: right; width: 80px">
            <UiButton
              v-if="h.kind === 'MANAGED'"
              variant="secondary"
              size="sm"
              :disabled="pending"
              @click="emit('routing', h.hostname, h.routeEnabled === false)"
            >
              {{
                h.routeEnabled === false
                  ? t('workerHostnames.enable')
                  : t('workerHostnames.disable')
              }}
            </UiButton>
            <UiButton
              v-else
              variant="secondary"
              size="sm"
              :disabled="pending"
              @click="emit('remove', h.hostname)"
              >{{ t('jsonEditor.remove') }}</UiButton
            >
          </td>
        </tr>
        <tr v-if="errors?.[h.hostname]" class="tbl-sub">
          <td colspan="4">
            <p
              role="alert"
              class="host-error"
              :data-host-error="h.hostname"
              style="margin: 0; color: var(--err); font-size: 12.5px"
            >
              {{ errors?.[h.hostname] }}
            </p>
          </td>
        </tr>
        <tr v-if="h.kind === 'CUSTOM' && h.verificationToken" class="tbl-sub">
          <td colspan="4">
            <div class="dns-box">
              <div class="dns-head">
                <strong>{{ t('workerHostnames.connect', { hostname: h.hostname }) }}</strong>
                <UiBadge :tone="isExpired(h) ? 'err' : 'warn'" dot>{{
                  isExpired(h)
                    ? t('workerHostnames.challengeExpired')
                    : t('workerHostnames.awaitingDns')
                }}</UiBadge>
              </div>
              <p class="dns-lead"
                >{{ t('workerHostnames.dnsLeadBefore') }}
                <b>{{ t('workerHostnames.verifyDns') }}</b>{{
                  t('workerHostnames.dnsLeadAfter')
                }}</p
              >
              <p v-if="h.preemption" class="dns-lead" data-preemption>{{
                t('workerHostnames.preemption')
              }}</p>
              <div v-if="domainConnectState(h) === 'loading'" class="dc-state dim">{{
                t('workerHostnames.checkingDomainConnect')
              }}</div>
              <div v-else-if="domainConnectHref(h)" class="dc-offer">
                <a
                  class="dc-link"
                  :href="domainConnectHref(h)!"
                  target="_blank"
                  rel="noopener noreferrer"
                  >{{ t('workerHostnames.setupAutomatically')
                  }}<template v-if="domainConnectProvider(h)">
                    {{
                      t('workerHostnames.atProvider', { provider: domainConnectProvider(h)! })
                    }}</template
                  ></a
                >
                <span class="dim">{{ t('workerHostnames.automaticSetupHint') }}</span>
              </div>
              <p v-else-if="domainConnectNote(h)" class="dc-fallback dim">{{
                domainConnectNote(h)
              }}</p>
              <table class="tbl dns-tbl">
                <thead>
                  <tr>
                    <th style="width: 40px">{{ t('workerHostnames.step') }}</th>
                    <th style="width: 70px">{{ t('workerDependencies.type') }}</th>
                    <th>{{ t('workerContainerClass.name') }}</th>
                    <th>{{ t('workerHostnames.value') }}</th>
                    <th>{{ t('workerHostnames.purpose') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>1</td>
                    <td><code>TXT</code></td>
                    <td>
                      <span class="dns-cell"
                        ><code>_openflare.{{ h.hostname }}</code>
                        <button
                          type="button"
                          class="dns-copy"
                          @click="copyText(`_openflare.${h.hostname}`)"
                          >{{
                            copied === `_openflare.${h.hostname}`
                              ? t('workerHostnames.copied')
                              : t('workerHostnames.copy')
                          }}</button
                        ></span
                      >
                    </td>
                    <td>
                      <span class="dns-cell"
                        ><code>{{ h.verificationToken }}</code>
                        <button
                          type="button"
                          class="dns-copy"
                          @click="copyText(h.verificationToken!)"
                          >{{
                            copied === h.verificationToken
                              ? t('workerHostnames.copied')
                              : t('workerHostnames.copy')
                          }}</button
                        ></span
                      >
                    </td>
                    <td class="dim"
                      >{{ t('workerHostnames.proofPurpose') }}
                      <template v-if="h.verificationExpiresAt">{{
                        t('workerHostnames.validUntil', {
                          date: new Date(h.verificationExpiresAt).toLocaleString(),
                        })
                      }}</template></td
                    >
                  </tr>
                  <tr>
                    <td>2</td>
                    <td><code>CNAME</code></td>
                    <td>
                      <span class="dns-cell"
                        ><code>{{ h.hostname }}</code>
                        <button type="button" class="dns-copy" @click="copyText(h.hostname)">{{
                          copied === h.hostname
                            ? t('workerHostnames.copied')
                            : t('workerHostnames.copy')
                        }}</button></span
                      >
                    </td>
                    <td>
                      <span v-if="defaultHostname" class="dns-cell"
                        ><code>{{ defaultHostname }}</code>
                        <button type="button" class="dns-copy" @click="copyText(defaultHostname)">{{
                          copied === defaultHostname
                            ? t('workerHostnames.copied')
                            : t('workerHostnames.copy')
                        }}</button></span
                      >
                      <span v-else class="dim">{{ t('workerHostnames.enableManagedFirst') }}</span>
                    </td>
                    <td class="dim">{{ t('workerHostnames.routePurpose') }}</td>
                  </tr>
                </tbody>
              </table>
              <ul class="dns-notes">
                <li
                  >{{ t('workerHostnames.noteRelativeBefore') }} <code>_openflare.api</code>
                  {{ t('workerHostnames.noteRelativeFor') }} <code>api.example.com</code
                  >{{ t('workerHostnames.noteRelativeAfter') }}</li
                >
                <li>{{ t('workerHostnames.noteApex') }}</li>
                <li
                  >{{ t('workerHostnames.noteCloudflareBefore') }}
                  <b>{{ t('workerHostnames.dnsOnly') }}</b>
                  {{ t('workerHostnames.noteCloudflareAfter') }}</li
                >
                <li
                  >{{ t('workerHostnames.noteExpiredBefore') }}
                  <b>{{ t('workerHostnames.refreshChallenge') }}</b>
                  {{ t('workerHostnames.noteExpiredAfter') }}</li
                >
              </ul>
              <div class="dns-actions">
                <UiButton
                  size="sm"
                  variant="primary"
                  :disabled="pending"
                  @click="emit('verify', h.hostname)"
                  >{{ t('workerHostnames.verifyDns') }}</UiButton
                >
                <UiButton size="sm" :disabled="pending" @click="emit('renew', h.hostname)">{{
                  t('workerHostnames.refreshChallenge')
                }}</UiButton>
              </div>
            </div>
          </td>
        </tr>
      </tbody>
      <tbody>
        <tr v-if="defaultHostname && !hostnames.some((h) => h.hostname === defaultHostname)">
          <td class="mono">{{ defaultHostname }}</td><td><UiBadge tone="neu">MANAGED</UiBadge></td
          ><td
            ><UiBadge tone="neu" dot>{{ t('workerHostnames.notAttached') }}</UiBadge></td
          >
          <td style="text-align: right"
            ><UiButton
              size="sm"
              :disabled="pending"
              @click="emit('routing', defaultHostname, true)"
              >{{ t('workerHostnames.enable') }}</UiButton
            ></td
          >
        </tr>
        <tr
          v-if="
            defaultHostname &&
            !hostnames.some((h) => h.hostname === defaultHostname) &&
            errors?.[defaultHostname]
          "
          class="tbl-sub"
        >
          <td colspan="4">
            <p
              role="alert"
              class="host-error"
              :data-host-error="defaultHostname"
              style="margin: 0; color: var(--err); font-size: 12.5px"
            >
              {{ errors?.[defaultHostname] }}
            </p>
          </td>
        </tr>
        <tr>
          <td colspan="3">
            <input
              v-model="draft"
              placeholder="api.example.com"
              style="width: 100%"
              class="mono"
              @keydown.enter="emit('add')"
            />
          </td>
          <td style="text-align: right">
            <UiButton variant="primary" size="sm" :disabled="pending" @click="emit('add')">{{
              t('workerHostnames.attach')
            }}</UiButton>
          </td>
        </tr>
      </tbody>
    </table>
    <div
      v-if="error"
      role="alert"
      style="
        padding: 10px 16px;
        border-top: 1px solid var(--b1);
        color: var(--err);
        font-size: 12.5px;
      "
      >{{ error }}</div
    >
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
</style>
