<script setup lang="ts">
definePageMeta({
  nav: 'Containers',
  crumbs: (r) => [{ label: 'containers', to: '/containers' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/containers/s/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'logs' }],
})
</script>

<template>
  <section class="card" style="padding: 28px; text-align: center" data-logs-placeholder>
    <UiIcon name="logs" :size="22" />
    <h2 style="font-size: 16px; margin: 10px 0 6px">Logs are coming soon</h2>
    <p class="muted" style="font-size: 13px; margin: 0">Container stdout/stderr streaming is not available from this cell yet.</p>
  </section>
</template>
