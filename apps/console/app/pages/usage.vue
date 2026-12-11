<script setup lang="ts">
import { legacyUsageRedirect } from '~/utils/legacyRoutes'

definePageMeta({ nav: 'Metrics' })
const route = useRoute()
await navigateTo(legacyUsageRedirect(route.query, route.hash), { replace: true })
</script>

<template><div /></template>
