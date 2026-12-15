<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId } from 'vue'
import { useI18n } from '~/composables/useI18n'

/*
 * Hovering (or focusing) the mark sets the flame alight: it sways, breathes, glows and sheds
 * embers — the same layered-sine motion as the promo video's logo. The motion eases in on
 * enter and settles back to the static mark on leave; nothing runs while idle, and
 * prefers-reduced-motion keeps the mark still.
 */
const { t: translate } = useI18n()
const glowId = `logo-glow-${useId()}`
const t = ref(0) // seconds of burn
const amp = ref(0) // 0 = static mark, 1 = fully alight
let lit = false
let raf = 0
let last = 0

function frame(now: number) {
  const elapsed = (now - last) / 1000
  last = now
  t.value += Math.min(0.05, elapsed) // no jump after a throttled/background frame
  // ease toward the target in real time: ~0.25s in, ~0.4s out
  const target = lit ? 1 : 0
  amp.value += (target - amp.value) * (1 - Math.exp(-elapsed / (lit ? 0.08 : 0.13)))
  if (!lit && amp.value < 0.005) {
    amp.value = 0
    raf = 0
    return
  }
  raf = requestAnimationFrame(frame)
}

function ignite() {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
  lit = true
  if (!raf) {
    last = performance.now()
    raf = requestAnimationFrame(frame)
  }
}
function douse() {
  lit = false
}
onBeforeUnmount(() => cancelAnimationFrame(raf))

const sway = computed(() => {
  const a = amp.value
  const s = t.value
  const sy = 1 + a * (0.09 * Math.sin(s * 7.1) + 0.04 * Math.sin(s * 11.3 + 1))
  const sx = 1 - a * 0.035 * Math.sin(s * 7.1 + 0.4)
  const sk = a * (3.5 * Math.sin(s * 4.3) + 1.5 * Math.sin(s * 9.7 + 2))
  return `skewX(${sk}deg) scale(${sx}, ${sy})`
})
const glow = computed(() => 0.7 * amp.value * (0.8 + 0.2 * Math.sin(t.value * 5.3)))
const core = computed(() => {
  const c = 0.95 + 0.08 * Math.sin(t.value * 9.1 + 0.7)
  return `scale(${0.48 * c}, ${0.55 * c}) translateY(6px)`
})
const embers = computed(() =>
  [0, 1, 2].map((k) => {
    const s = t.value
    const period = 1.5 + k * 0.31
    const ph = ((s + k * 0.61) % period) / period
    return {
      x: 32 + (k - 1) * 5 * ph + Math.sin(k * 2.1 + s * 2.5) * 2.5 * ph,
      y: 16 - ph * 26,
      r: 2 * (1 - 0.6 * ph),
      o: Math.sin(Math.PI * ph) * 0.85 * amp.value,
    }
  })
)

const FLAME =
  'M34 4C35.5 15 43 22 43 36A11 11 0 0 1 21 36C21 27.5 25.5 22 28 16C29 20.5 30.6 22.6 32 23.6C32.4 17 33 10.5 34 4Z'
</script>

<template>
  <NuxtLink
    to="/"
    class="logo"
    :aria-label="translate('shell.home')"
    @mouseenter="ignite"
    @mouseleave="douse"
    @focus="ignite"
    @blur="douse"
  >
    <svg width="26" height="26" viewBox="0 0 64 64" aria-hidden="true" overflow="visible">
      <defs>
        <filter :id="glowId" x="-100%" y="-100%" width="300%" height="300%">
          <feGaussianBlur stdDeviation="4" />
        </filter>
      </defs>
      <path
        d="M44.62 17.98A22 22 0 1 1 19.38 17.98"
        fill="none"
        style="stroke: var(--logo-ring)"
        stroke-width="7"
        stroke-linecap="round"
      />
      <g class="logo-flame" :style="{ transform: sway }">
        <path
          v-if="amp > 0"
          :d="FLAME"
          :filter="`url(#${glowId})`"
          :opacity="glow"
          style="fill: var(--logo-flame)"
        />
        <path :d="FLAME" style="fill: var(--logo-flame)" />
        <path
          v-if="amp > 0"
          class="logo-core"
          :d="FLAME"
          fill="#FFE3C2"
          :opacity="0.55 * amp"
          :style="{ transform: core }"
        />
      </g>
      <template v-if="amp > 0">
        <circle
          v-for="(e, k) in embers"
          :key="k"
          :cx="e.x"
          :cy="e.y"
          :r="e.r"
          fill="#FFB27A"
          :opacity="e.o"
        />
      </template>
    </svg>
  </NuxtLink>
</template>

<style scoped>
.logo-flame {
  transform-box: view-box;
  transform-origin: 32px 46px;
}
.logo-core {
  transform-box: view-box;
  transform-origin: 32px 45px;
}
</style>
