<script setup lang="ts">
definePageMeta({
  nav: 'Operations',
  crumbs: () => [{ label: 'observability' }, { label: 'operations' }],
})
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 20px">
    <div>
      <div class="gl" style="margin-bottom: 6px">Observability</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">
        Operations
      </h1>
      <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
        Audit management operations against KV, R2, D1 and queues across cells.
      </p>
    </div>
    <ObservabilityOperationsExplorer />
  </div>
</template>
