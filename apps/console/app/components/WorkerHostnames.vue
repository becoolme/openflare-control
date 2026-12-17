<script setup lang="ts">
/** Thin Worker adapter around the shared domain table. The page owns
 *  validation, mutations and inline error text. */
import { computed } from 'vue'
import DomainTable from './DomainTable.vue'
import type { DnsProgress } from '~/composables/useCloudflareDns'
import type { DomainConnectState, WorkerHostname } from '~/utils/hostnames'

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
const draft = defineModel<string>('draft', { required: true })
const emit = defineEmits<{
  routing: [hostname: string, enabled: boolean]
  verify: [hostname: string]
  renew: [hostname: string]
  tlsCheck: [hostname: string]
  add: []
  remove: [hostname: string]
  copy: [hostname: string]
}>()
const securityHref = computed(() =>
  props.securityPath
    ? (hostname: string) => `${props.securityPath}&host=${encodeURIComponent(hostname)}`
    : undefined
)
function onRouting(hostname: string, enabled: boolean) {
  emit('routing', hostname, enabled)
}
</script>

<template>
  <DomainTable
    v-model:draft="draft"
    variant="worker"
    :rows="hostnames"
    :security-href="securityHref"
    :default-hostname="defaultHostname"
    :dns-states="dnsStates"
    :domain-connect="domainConnect"
    :error="error"
    :errors="errors"
    :pending="pending"
    @routing="onRouting"
    @verify="emit('verify', $event)"
    @renew="emit('renew', $event)"
    @tls-check="emit('tlsCheck', $event)"
    @add="emit('add')"
    @remove="emit('remove', $event)"
    @copy="emit('copy', $event)"
  />
</template>
