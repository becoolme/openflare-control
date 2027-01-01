<script setup lang="ts">
// /security was one tabbed page; it now opens the first section, keeping
// links that carry ?team= working.
definePageMeta({
  redirect: (to) => ({ path: '/security/firewall', query: to.query }),
})
</script>
<template>
  <div />
</template>
