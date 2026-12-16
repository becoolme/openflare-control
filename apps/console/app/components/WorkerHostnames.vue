<script setup lang="ts">
/**
 * Hostname manager for the worker settings page: canonical URL per row
 * (copy + open), kind and lifecycle status, attach/remove. Purely
 * presentational — the page owns validation, mutations and the inline
 * error text.
 */
import CloudflareDnsResult from './CloudflareDnsResult.vue'
import type { DnsProgress } from '~/composables/useCloudflareDns'
import { ref, useId } from 'vue'
import type { DomainConnectState, WorkerHostname } from '~/utils/hostnames'
import {
  domainConnectApplyUrl,
  domainConnectFallback,
  hostnameTone,
  isRoutedHostname,
  tlsStateView,
  workerUrl,
} from '~/utils/hostnames'
import { useI18n } from '~/composables/useI18n'

const props = defineProps<{
  securityPath?: string
  defaultHostname?: string | null
  hostnames: WorkerHostname[]
  dnsStates?: ReadonlyMap<string, DnsProgress>
  /** Per-hostname Domain Connect detection state, keyed by hostname. */
  domainConnect?: Record<string, DomainConnectState>
  /** Inline mutation/validation error — conflicts must not hide in a toast. */
  error: string | null
  /** Per-hostname action errors, keyed by hostname — rendered in that hostname's row. */
  errors?: Record<string, string | null>
  pending: boolean
}>()
const { t } = useI18n()
const draft = defineModel<string>('draft', { required: true })
const copied = ref<string | null>(null)
const hostnameInputId = `worker-hostname-input-${useId()}`
const hostnameErrorId = `worker-hostname-error-${useId()}`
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
  return tlsStateView(h, { t })
}
function domainConnectState(h: WorkerHostname) {
  return props.domainConnect?.[h.hostname]
}
function domainConnectHref(h: WorkerHostname) {
  return domainConnectApplyUrl(domainConnectState(h))
}
function domainConnectNote(h: WorkerHostname) {
  return domainConnectFallback(domainConnectState(h), t)
}
const confirmRemove = ref<string | null>(null)
function confirmRemoval(hostname: string) {
  confirmRemove.value = null
  emit('remove', hostname)
}
function domainConnectProvider(h: WorkerHostname) {
  const state = domainConnectState(h)
  return state && state !== 'loading' ? (state.providerName ?? null) : null
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <span class="sec-t" style="font-size: 14px">{{ t('worker.hostnames.title') }}</span>
      <span class="mono dim" style="font-size: 12px; margin-left: 8px">{{ hostnames.length }}</span>
    </div>
    <table class="tbl">
      <tbody>
        <tr v-if="hostnames.length === 0">
          <td class="muted" style="padding: 14px 16px">{{ t('overview.noHostnames') }}</td>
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
                :label="t('worker.hostnames.copyUrlAria', { hostname: h.hostname })"
                style="width: 22px; height: 22px"
                @click="emit('copy', h.hostname)"
              />
              <NuxtLink
                v-if="securityPath"
                class="lnk sm"
                :to="securityPath + '&amp;host=' + encodeURIComponent(h.hostname)"
                >{{ t('nav.Security') }}</NuxtLink
              >
            </div>
            <div v-if="h.kind === 'CUSTOM' && !h.verificationToken" class="sm tls-cell">
              <template v-if="h.verifiedAt">
                <div class="tls-line">
                  <span>{{ t('worker.hostnames.dnsVerified') }}</span>
                  <span class="dim">·</span>
                  <span class="tls-state" :class="`tls-${tlsView(h).tone}`">{{
                    tlsView(h).label
                  }}</span>
                  <span v-if="tlsView(h).expiringSoon" class="dim">{{
                    t('worker.hostnames.renewalOverdue')
                  }}</span>
                  <span v-if="tlsView(h).actionRequired" class="tls-action">{{
                    t('worker.hostnames.actionRequired')
                  }}</span>
                  <span v-if="tlsView(h).nextRetryLabel" class="dim"
                    >· {{ tlsView(h).nextRetryLabel }}</span
                  >
                  <span v-if="tlsView(h).checkedAgo" class="dim"
                    >· {{ t('worker.hostnames.checked', { ago: tlsView(h).checkedAgo! })
                    }}<template v-if="tlsView(h).stale">
                      — {{ t('worker.hostnames.stale') }}</template
                    ></span
                  >
                  <button
                    type="button"
                    class="dns-copy tls-recheck"
                    :disabled="pending"
                    :title="t('worker.hostnames.tlsCheckTitle', { hostname: h.hostname })"
                    @click="emit('tlsCheck', h.hostname)"
                    >{{
                      tlsView(h).actionRequired
                        ? t('worker.hostnames.retryNow')
                        : t('worker.hostnames.checkTls')
                    }}</button
                  >
                </div>
                <div v-if="tlsView(h).detail" class="tls-detail">{{ tlsView(h).detail }}</div>
                <div v-if="tlsView(h).hint" class="tls-hint">{{ tlsView(h).hint }}</div>
              </template>
              <UiButton v-else size="sm" :disabled="pending" @click="emit('renew', h.hostname)">{{
                t('worker.hostnames.verifyOwnership')
              }}</UiButton>
            </div>
          </td>
          <td style="width: 100px"
            ><UiBadge tone="neu">{{ h.kind }}</UiBadge></td
          >
          <td style="width: 110px"
            ><UiBadge :tone="h.routeEnabled === false ? 'neu' : hostnameTone(h.status)" dot>{{
              h.routeEnabled === false ? 'DISABLED' : h.status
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
              {{ h.routeEnabled === false ? t('common.enable') : t('common.disable') }}
            </UiButton>
            <UiButton
              v-else
              variant="secondary"
              size="sm"
              :disabled="pending"
              @click="confirmRemove = h.hostname"
              >{{ t('worker.hostnames.remove') }}</UiButton
            >
          </td>
        </tr>
        <tr v-if="confirmRemove === h.hostname" class="tbl-sub">
          <td colspan="4">
            <div class="dns-box" role="alertdialog" :aria-label="`Confirm remove ${h.hostname}`">
              <span>
                Remove {{ h.hostname }}? The worker stops being reachable at this hostname, and DNS
                verification must be repeated to re-add it.
              </span>
              <div class="dns-actions" style="margin-top: 8px">
                <UiButton
                  size="sm"
                  class="danger"
                  :disabled="pending"
                  :aria-label="`Confirm remove ${h.hostname}`"
                  @click="confirmRemoval(h.hostname)"
                  >Confirm remove</UiButton
                >
                <UiButton size="sm" :disabled="pending" @click="confirmRemove = null"
                  >Cancel</UiButton
                >
              </div>
            </div>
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
                <strong>{{ t('worker.hostnames.connectTitle', { hostname: h.hostname }) }}</strong>
                <UiBadge :tone="isExpired(h) ? 'err' : 'warn'" dot>{{
                  isExpired(h)
                    ? t('worker.hostnames.challengeExpired')
                    : t('worker.hostnames.awaitingDns')
                }}</UiBadge>
              </div>
              <CloudflareDnsResult :state="dnsStates?.get(h.hostname)">
                <p class="dns-lead"
                  >{{ t('worker.hostnames.dnsLeadBefore') }}
                  <b>{{ t('worker.hostnames.verifyDns') }}</b>{{
                    t('worker.hostnames.dnsLeadAfter')
                  }}</p
                >
                <p v-if="h.preemption" class="dns-lead" data-preemption>{{
                  t('worker.hostnames.preemption')
                }}</p>
                <div v-if="domainConnectState(h) === 'loading'" class="dc-state dim">{{
                  t('worker.hostnames.dcChecking')
                }}</div>
                <div v-else-if="domainConnectHref(h)" class="dc-offer">
                  <a
                    class="dc-link"
                    :href="domainConnectHref(h)!"
                    target="_blank"
                    rel="noopener noreferrer"
                    >{{ t('worker.hostnames.dcOffer')
                    }}<template v-if="domainConnectProvider(h)">
                      {{
                        t('worker.hostnames.dcAtProvider', { provider: domainConnectProvider(h)! })
                      }}</template
                    ></a
                  >
                  <span class="dim">{{ t('worker.hostnames.dcOfferNote') }}</span>
                </div>
                <p v-else-if="domainConnectNote(h)" class="dc-fallback dim">{{
                  domainConnectNote(h)
                }}</p>
                <table class="tbl dns-tbl">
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
                          ><code>_openflare.{{ h.hostname }}</code>
                          <button
                            type="button"
                            class="dns-copy"
                            :aria-label="
                              t('worker.hostnames.copyTxtNameAria', { hostname: h.hostname })
                            "
                            @click="copyText(`_openflare.${h.hostname}`)"
                            >{{
                              copied === `_openflare.${h.hostname}`
                                ? t('common.copied')
                                : t('common.copy')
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
                            :aria-label="
                              t('worker.hostnames.copyTxtValueAria', { hostname: h.hostname })
                            "
                            @click="copyText(h.verificationToken!)"
                            >{{
                              copied === h.verificationToken ? t('common.copied') : t('common.copy')
                            }}</button
                          ></span
                        >
                      </td>
                      <td class="dim"
                        >{{ t('worker.hostnames.provesOwnership') }}
                        <template v-if="h.verificationExpiresAt">{{
                          t('worker.hostnames.validUntil', {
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
                          <button
                            type="button"
                            class="dns-copy"
                            :aria-label="
                              t('worker.hostnames.copyCnameNameAria', { hostname: h.hostname })
                            "
                            @click="copyText(h.hostname)"
                            >{{
                              copied === h.hostname ? t('common.copied') : t('common.copy')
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
                              t('worker.hostnames.copyCnameTargetAria', { hostname: h.hostname })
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
                <ul class="dns-notes">
                  <li
                    >{{ t('worker.hostnames.note1Before') }} <code>_openflare.api</code>
                    {{ t('worker.hostnames.note1For') }} <code>api.example.com</code
                    >{{ t('worker.hostnames.note1End') }}</li
                  >
                  <li>{{ t('worker.hostnames.note2') }}</li>
                  <li
                    >{{ t('worker.hostnames.note3Before') }}
                    <b>{{ t('worker.hostnames.dnsOnly') }}</b>
                    {{ t('worker.hostnames.note3After') }}</li
                  >
                  <li
                    >{{ t('worker.hostnames.note4Before') }}
                    <b>{{ t('worker.hostnames.refreshChallenge') }}</b>
                    {{ t('worker.hostnames.note4After') }}</li
                  >
                </ul>
              </CloudflareDnsResult>
              <div class="dns-actions">
                <UiButton
                  size="sm"
                  variant="primary"
                  :disabled="pending || dnsStates?.get(h.hostname)?.phase === 'checking'"
                  @click="emit('verify', h.hostname)"
                  >{{ t('worker.hostnames.verifyDns') }}</UiButton
                >
                <UiButton size="sm" :disabled="pending" @click="emit('renew', h.hostname)">{{
                  t('worker.hostnames.refreshChallenge')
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
            ><UiBadge tone="neu" dot>{{ t('worker.hostnames.notAttached') }}</UiBadge></td
          >
          <td style="text-align: right"
            ><UiButton
              size="sm"
              :disabled="pending"
              @click="emit('routing', defaultHostname, true)"
              >{{ t('common.enable') }}</UiButton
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
    </table>
    <div
      v-if="error"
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
