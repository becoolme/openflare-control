<script setup lang="ts">
definePageMeta({
  nav: 'Logs',
  crumbs: () => [{ label: 'observability' }, { label: 'logs' }],
})
</script>

<template>
  <div class="wrap" style="display:flex;flex-direction:column;gap:20px">
    <div>
      <div class="gl" style="margin-bottom:6px">Observability</div>
      <h1 style="margin:0;font-size:26px;font-weight:600;letter-spacing:-0.03em">Logs</h1>
      <p class="muted" style="margin:6px 0 0;font-size:13.5px">Search worker events and invocation records across cells.</p>
    </div>
    <ObservabilityLogsExplorer />
  </div>
</template>
