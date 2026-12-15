<script setup lang="ts">
/** Approval page for `of login --browser`. The CLI opens this with its PKCE
 *  challenge, a loopback port and a state nonce; approving asks the plane for
 *  a one-time code and sends the browser back to the CLI's 127.0.0.1 listener. */
definePageMeta({
  nav: 'API Keys',
  crumbs: () => [{ label: 'cli login' }],
})

const route = useRoute()
const action = useAction()
const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
const challenge = q('challenge')
const port = Number(q('port'))
const state = q('state')
const label = (q('label') || 'of CLI').slice(0, 80)
const valid =
  /^[A-Za-z0-9_-]{43}$/.test(challenge) &&
  Number.isInteger(port) && port >= 1024 && port <= 65535 &&
  /^[A-Za-z0-9_-]{16,128}$/.test(state)
const finished = ref<'approved' | 'denied' | null>(null)

function back(params: Record<string, string>) {
  const qs = new URLSearchParams({ ...params, state }).toString()
  window.location.href = `http://127.0.0.1:${port}/callback?${qs}`
}

async function approve() {
  const res = await action.run(() =>
    consoleApi<{ code: string }>('/api/v1/cli-auth/approve', {
      method: 'POST',
      body: JSON.stringify({ challenge, label }),
    })
  )
  if (res === undefined) return
  finished.value = 'approved'
  back({ code: res.code })
}
function deny() {
  if (action.pending.value || finished.value) return
  finished.value = 'denied'
  back({ error: 'access_denied' })
}
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 20px; max-width: 560px">
    <div>
      <div class="gl" style="margin-bottom: 6px">Access</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">Authorize the <code class="mono">of</code> CLI</h1>
    </div>
    <section v-if="!valid" class="card" style="padding: 16px 18px; border-color: var(--err)">
      This link is not a valid CLI login request. Run <code class="mono">of login --browser</code> again.
    </section>
    <section v-else-if="finished" class="card" style="padding: 16px 18px">
      <template v-if="finished === 'approved'">Approved. You can return to your terminal.</template>
      <template v-else>Denied. You can close this tab.</template>
    </section>
    <section v-else class="card" style="padding: 16px 18px; display: flex; flex-direction: column; gap: 14px">
      <p style="margin: 0; font-size: 14px">
        A command-line session on <strong>this computer</strong> (<code class="mono">127.0.0.1:{{ port }}</code>) is
        asking for full management access. Approving creates a revocable API key
        named <code class="mono">{{ label }}</code>, valid for 90 days. Only approve if you just ran
        <code class="mono">of login --browser</code>.
      </p>
      <p v-if="action.error.value" role="status" style="margin: 0; color: var(--err)">{{ action.error.value }}</p>
      <div style="display: flex; gap: 10px">
        <UiButton variant="primary" :disabled="action.pending.value || !!finished" @click="approve">Approve</UiButton>
        <UiButton variant="secondary" :disabled="action.pending.value || !!finished" @click="deny">Deny</UiButton>
      </div>
    </section>
  </div>
</template>
