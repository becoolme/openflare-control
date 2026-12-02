<script setup lang="ts">
/**
 * Hostname manager for the worker settings page: canonical URL per row
 * (copy + open), kind and lifecycle status, attach/remove. Purely
 * presentational — the page owns validation, mutations and the inline
 * error text, so this stays mountable without Nuxt composables.
 */
import type { WorkerHostname } from '~/utils/hostnames'
import { hostnameTone, isRoutedHostname, workerUrl } from '~/utils/hostnames'

defineProps<{
  defaultHostname?: string | null
  hostnames: WorkerHostname[]
  /** Inline mutation/validation error — conflicts must not hide in a toast. */
  error: string | null
  pending: boolean
}>()
const draft = defineModel<string>('draft', { required: true })
const emit = defineEmits<{
  routing: [hostname: string, enabled: boolean]
  verify: [hostname: string]
  renew: [hostname: string]
  add: []
  remove: [hostname: string]
  copy: [hostname: string]
}>()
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
        <tr v-for="h in hostnames" :key="h.hostname">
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
            <div v-if="h.kind === 'CUSTOM'" class="sm">
              <template v-if="h.verificationToken">
                <div style="margin: 4px 0 6px"
                  >1. Prove ownership — create this TXT record at your DNS provider:</div
                >
                <div
                  >TXT <code>_openflare.{{ h.hostname }}</code></div
                >
                <code>{{ h.verificationToken }}</code>
                <div v-if="h.verificationExpiresAt"
                  >Expires {{ new Date(h.verificationExpiresAt).toLocaleString() }}</div
                >
                <div v-if="defaultHostname" style="margin: 6px 0"
                  >2. Route traffic — CNAME <code>{{ h.hostname }}</code> to
                  <code>{{ defaultHostname }}</code></div
                >
                <UiButton size="sm" :disabled="pending" @click="emit('verify', h.hostname)"
                  >Verify DNS</UiButton
                >
                <UiButton size="sm" :disabled="pending" @click="emit('renew', h.hostname)"
                  >Refresh challenge</UiButton
                >
              </template>
              <span v-else-if="h.verifiedAt">DNS ownership verified · TLS untested</span>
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
              @click="emit('remove', h.hostname)"
              >Remove</UiButton
            >
          </td>
        </tr>
        <tr v-if="defaultHostname && !hostnames.some((h) => h.hostname === defaultHostname)">
          <td class="mono">{{ defaultHostname }}</td><td>MANAGED</td><td>Not attached</td>
          <td style="text-align: right"
            ><UiButton size="sm" :disabled="pending" @click="emit('routing', defaultHostname, true)"
              >Enable</UiButton
            ></td
          >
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
