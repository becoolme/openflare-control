<script setup lang="ts">
/**
 * Hostname manager for the worker settings page: canonical URL per row
 * (copy + open), kind and lifecycle status, attach/remove. Purely
 * presentational — the page owns validation, mutations and the inline
 * error text, so this stays mountable without Nuxt composables.
 */
import type { WorkerHostname } from '~/utils/hostnames'
import { hostnameTone, workerUrl } from '~/utils/hostnames'

defineProps<{
  hostnames: WorkerHostname[]
  /** Inline mutation/validation error — conflicts must not hide in a toast. */
  error: string | null
  pending: boolean
}>()
const draft = defineModel<string>('draft', { required: true })
const emit = defineEmits<{
  add: []
  remove: [hostname: string]
  copy: [hostname: string]
}>()

const inpStyle =
  'padding: 7px 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; outline: none'
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <span class="sec-t" style="font-size: 14px">Hostnames</span>
      <span class="mono dim" style="font-size: 12px; margin-left: 8px">{{ hostnames.length }}</span>
      <span class="muted" style="font-size: 12px; margin-left: 8px"
        >ingress routes requests by Host header</span
      >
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
              <a
                :href="workerUrl(h.hostname)"
                target="_blank"
                rel="noopener"
                style="color: inherit"
                >{{ h.hostname }}</a
              >
              <UiIconButton
                icon="copy"
                :size="12"
                :label="`Copy ${h.hostname} URL`"
                style="width: 22px; height: 22px"
                @click="emit('copy', h.hostname)"
              />
            </div>
          </td>
          <td style="width: 100px"
            ><UiBadge tone="neu">{{ h.kind }}</UiBadge></td
          >
          <td style="width: 110px"
            ><UiBadge :tone="hostnameTone(h.status)" dot>{{ h.status }}</UiBadge></td
          >
          <td style="text-align: right; width: 80px">
            <UiButton
              variant="secondary"
              size="sm"
              :disabled="pending"
              @click="emit('remove', h.hostname)"
              >Remove</UiButton
            >
          </td>
        </tr>
        <tr>
          <td colspan="3">
            <input
              v-model="draft"
              placeholder="api.example.com"
              :style="inpStyle"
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
