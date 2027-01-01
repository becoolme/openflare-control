#!/usr/bin/env node
// One-time macOS/Linux setup for worker-hostname wildcards in the all-in-one
// stack: point the system resolver at the compose worker-dns service for the
// workers domain, so `http://<worker>.workers.local:<ingress-port>` resolves
// in any browser with no per-host /etc/hosts editing.
//
//   node scripts/all-in-one-local-dns.mjs [--domain workers.local] [--port 15353]
//
// macOS: writes /etc/resolver/<domain> via sudo (you will be prompted once).
// Linux: prints the systemd-resolved drop-in to install (distros vary too
// much to write it safely unattended). Idempotent; rerun after changing
// WORKERS_DOMAIN or WORKERS_DNS_PORT in .env.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { platform, tmpdir } from 'node:os'
import { join } from 'node:path'

const argValue = (flag, dflt) => {
  const i = process.argv.indexOf(flag)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt
}
const domain = argValue('--domain', process.env.WORKERS_DOMAIN || 'workers.local')
const port = argValue('--port', process.env.WORKERS_DNS_PORT || '15353')

if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(domain) || !domain.includes('.')) {
  console.error(`refusing implausible domain ${domain}`)
  process.exit(1)
}
const portNum = Number(port)
if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
  console.error(`bad port ${port}`)
  process.exit(1)
}
if (portNum === 5353) {
  console.error(
    'udp/5353 is owned by macOS mDNSResponder — the compose default 15353 exists for a reason.'
  )
  process.exit(1)
}

const body = `# written by all-in-one-local-dns.mjs — worker hostnames for the\n# local openflare all-in-one stack resolve through the compose worker-dns.\nnameserver 127.0.0.1\nport ${portNum}\n`

if (platform() === 'darwin') {
  // Stage the resolver file inside a private mkdtemp directory: the previous
  // fixed /tmp path was predictable, so a local user could pre-plant a
  // symlink there and the write would truncate its target as the operator.
  const staging = mkdtempSync(join(tmpdir(), 'openflare-resolver-'))
  const tmp = join(staging, domain)
  writeFileSync(tmp, body, { mode: 0o600 })
  try {
    execFileSync('sudo', ['mkdir', '-p', '/etc/resolver'], { stdio: 'inherit' })
    execFileSync('sudo', ['cp', tmp, `/etc/resolver/${domain}`], { stdio: 'inherit' })
    console.log(`installed /etc/resolver/${domain}`)
    rmSync(staging, { recursive: true, force: true })
  } catch {
    // The staging directory deliberately survives this failure path: the
    // manual instructions below copy out of it. It is private (0700) and
    // unpredictable, so leaving it behind is safe, and the OS reaps /tmp.
    console.error('sudo failed — rerun and enter your password, or install by hand:')
    console.error(`  sudo mkdir -p /etc/resolver && sudo cp ${tmp} /etc/resolver/${domain}`)
    process.exit(1)
  }
  // proof, not vibes: the system resolver must answer through the new file.
  const probe = `probe-${Date.now().toString(36)}.${domain}`
  try {
    const out = execFileSync('dscacheutil', ['-q', 'host', '-a', 'name', probe], {
      encoding: 'utf8',
    })
    if (out.includes('127.0.0.1')) {
      console.log(`verified: ${probe} → 127.0.0.1 through the system resolver`)
    } else {
      console.error(`resolver file installed but ${probe} does not resolve yet:`)
      console.error(out.trim() || '(empty answer)')
      console.error(
        'is the stack up? docker compose -f docker-compose.all-in-one.yml ps worker-dns'
      )
      process.exit(1)
    }
  } catch (e) {
    console.error(`probe failed: ${e.message}`)
    process.exit(1)
  }
} else if (platform() === 'linux') {
  console.error('linux: point systemd-resolved at the compose DNS for this domain:')
  console.error('')
  console.error('  # /etc/systemd/resolved.conf.d/workers-local.conf')
  console.error('  [Resolve]')
  console.error(`  DNS=127.0.0.1:${portNum}`)
  console.error(`  Domains=~${domain}`)
  console.error('')
  console.error('then: sudo systemctl restart systemd-resolved')
  console.error(
    '(untested on every distro — verify with: dig @127.0.0.1 -p ' + portNum + ' x.' + domain + ')'
  )
} else {
  console.error(
    `${platform()}: no per-domain resolver mechanism — use http://<worker>.${domain} with a public wildcard DNS instead, or configure your resolver manually:`
  )
  console.error('')
  console.error(body)
}
