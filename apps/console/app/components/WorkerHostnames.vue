<script setup lang="ts">
/**
 * Hostname manager for the worker settings page: canonical URL per row
 * (copy + open), kind and lifecycle status, attach/remove. Purely
 * presentational — the page owns validation, mutations and the inline
 * error text, so this stays mountable without Nuxt composables.
 */
import { ref } from 'vue'
import type { DomainConnectState, WorkerHostname } from '~/utils/hostnames'
import {
  domainConnectApplyUrl,
  domainConnectFallback,
  hostnameTone,
  isRoutedHostname,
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
function domainConnectState(h: WorkerHostname) {
  return props.domainConnect?.[h.hostname]
}
function domainConnectHref(h: WorkerHostname) {
  return domainConnectApplyUrl(domainConnectState(h))
}
function domainConnectNote(h: WorkerHostname) {
  return domainConnectFallback(domainConnectState(h))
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
      <span class="sec-t" style="font-size: 14px">Hostnames</span>
      <span class="mono dim" style="font-size: 12px; margin-left: 8px">{{ hostnames.length }}</span>
    </div>
    <table class="tbl">
      <tbody>
        <tr v-if="hostnames.length === 0">
          <td class="muted" style="padding: 14px 16px"
            >No hostnames — the worker is unreachable from the ingress.</td
          >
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
                :label="`Copy ${h.hostname} URL`"
                style="width: 22px; height: 22px"
                @click="emit('copy', h.hostname)"
              />
            </div>
            <div v-if="h.kind === 'CUSTOM' && !h.verificationToken" class="sm tls-cell">
              <template v-if="h.verifiedAt">
                <div class="tls-line">
                  <span>DNS verified</span>
                  <span class="dim">·</span>
                  <span class="tls-state" :class="`tls-${tlsView(h).tone}`">{{
                    tlsView(h).label
                  }}</span>
                  <span v-if="tlsView(h).expiringSoon" class="dim">(renewal overdue)</span>
                  <span v-if="tlsView(h).actionRequired" class="tls-action">action required</span>
                  <span v-if="tlsView(h).nextRetryLabel" class="dim"
                    >· {{ tlsView(h).nextRetryLabel }}</span
                  >
                  <span v-if="tlsView(h).checkedAgo" class="dim"
                    >· checked {{ tlsView(h).checkedAgo
                    }}<template v-if="tlsView(h).stale"> — stale</template></span
                  >
                  <button
                    type="button"
                    class="dns-copy tls-recheck"
                    :disabled="pending"
                    :title="`Probe the TLS handshake for ${h.hostname} now`"
                    @click="emit('tlsCheck', h.hostname)"
                    >{{ tlsView(h).actionRequired ? 'Retry now' : 'Check TLS' }}</button
                  >
                </div>
                <div v-if="tlsView(h).detail" class="tls-detail">{{ tlsView(h).detail }}</div>
                <div v-if="tlsView(h).hint" class="tls-hint">{{ tlsView(h).hint }}</div>
              </template>
              <UiButton v-else size="sm" :disabled="pending" @click="emit('renew', h.hostname)"
                >Verify ownership</UiButton
              >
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
              {{ h.routeEnabled === false ? 'Enable' : 'Disable' }}
            </UiButton>
            <UiButton
              v-else
              variant="secondary"
              size="sm"
              :disabled="pending"
              @click="confirmRemove = h.hostname"
              >Remove</UiButton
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
                <strong>Connect {{ h.hostname }}</strong>
                <UiBadge :tone="isExpired(h) ? 'err' : 'warn'" dot>{{
                  isExpired(h) ? 'Challenge expired' : 'Awaiting DNS'
                }}</UiBadge>
              </div>
              <p class="dns-lead"
                >Add these records at your DNS provider, then press <b>Verify DNS</b>. Records
                usually propagate within minutes; some providers take up to an hour.</p
              >
              <p v-if="h.preemption" class="dns-lead" data-preemption
                >Another unverified claim for this hostname is pending. This is your competing
                challenge; the first claimant to prove the TXT record becomes verified.</p
              >
              <div v-if="domainConnectState(h) === 'loading'" class="dc-state dim"
                >Checking for one-click DNS setup…</div
              >
              <div v-else-if="domainConnectHref(h)" class="dc-offer">
                <a
                  class="dc-link"
                  :href="domainConnectHref(h)!"
                  target="_blank"
                  rel="noopener noreferrer"
                  >Set up DNS automatically<template v-if="domainConnectProvider(h)">
                    at {{ domainConnectProvider(h) }}</template
                  ></a
                >
                <span class="dim"
                  >Opens your DNS provider to review and apply both records. The manual records
                  below remain available.</span
                >
              </div>
              <p v-else-if="domainConnectNote(h)" class="dc-fallback dim">{{
                domainConnectNote(h)
              }}</p>
              <table class="tbl dns-tbl">
                <thead>
                  <tr>
                    <th style="width: 40px">Step</th>
                    <th style="width: 70px">Type</th>
                    <th>Name</th>
                    <th>Value</th>
                    <th>Purpose</th>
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
                          >{{ copied === `_openflare.${h.hostname}` ? 'Copied' : 'Copy' }}</button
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
                          >{{ copied === h.verificationToken ? 'Copied' : 'Copy' }}</button
                        ></span
                      >
                    </td>
                    <td class="dim"
                      >Proves you own the domain.
                      <template v-if="h.verificationExpiresAt"
                        >Valid until
                        {{ new Date(h.verificationExpiresAt).toLocaleString() }}.</template
                      ></td
                    >
                  </tr>
                  <tr>
                    <td>2</td>
                    <td><code>CNAME</code></td>
                    <td>
                      <span class="dns-cell"
                        ><code>{{ h.hostname }}</code>
                        <button type="button" class="dns-copy" @click="copyText(h.hostname)">{{
                          copied === h.hostname ? 'Copied' : 'Copy'
                        }}</button></span
                      >
                    </td>
                    <td>
                      <span v-if="defaultHostname" class="dns-cell"
                        ><code>{{ defaultHostname }}</code>
                        <button type="button" class="dns-copy" @click="copyText(defaultHostname)">{{
                          copied === defaultHostname ? 'Copied' : 'Copy'
                        }}</button></span
                      >
                      <span v-else class="dim">Enable the managed hostname first</span>
                    </td>
                    <td class="dim">Routes traffic to this worker once verified.</td>
                  </tr>
                </tbody>
              </table>
              <ul class="dns-notes">
                <li
                  >Enter Name relative to your zone if your provider appends it (e.g.
                  <code>_openflare.api</code> for <code>api.example.com</code>).</li
                >
                <li
                  >Apex domains can't use CNAME — use ALIAS / ANAME / CNAME flattening, or attach a
                  subdomain.</li
                >
                <li
                  >Behind Cloudflare? Set the CNAME to <b>DNS only</b> (grey cloud) so TLS
                  terminates here.</li
                >
                <li>Challenge expired? Press <b>Refresh challenge</b> and update the TXT value.</li>
              </ul>
              <div class="dns-actions">
                <UiButton
                  size="sm"
                  variant="primary"
                  :disabled="pending"
                  @click="emit('verify', h.hostname)"
                  >Verify DNS</UiButton
                >
                <UiButton size="sm" :disabled="pending" @click="emit('renew', h.hostname)"
                  >Refresh challenge</UiButton
                >
              </div>
            </div>
          </td>
        </tr>
      </tbody>
      <tbody>
        <tr v-if="defaultHostname && !hostnames.some((h) => h.hostname === defaultHostname)">
          <td class="mono">{{ defaultHostname }}</td><td><UiBadge tone="neu">MANAGED</UiBadge></td
          ><td><UiBadge tone="neu" dot>Not attached</UiBadge></td>
          <td style="text-align: right"
            ><UiButton size="sm" :disabled="pending" @click="emit('routing', defaultHostname, true)"
              >Enable</UiButton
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
            <UiButton variant="primary" size="sm" :disabled="pending" @click="emit('add')"
              >Attach</UiButton
            >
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
