#!/usr/bin/env node

// Verifies that the public documentation deployment serves the content shape
// produced from docs-site/ in this repository, not the retired documentation.
// The build workflow uses --root against the just-built output; the deploy
// workflow uses the default production URL after publication.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TextDecoder, TextEncoder } from 'node:util'

export const productionOrigin = 'https://docs.openflare.app'

// Keep these markers tied to user-visible behavior that changed after the
// retired documentation was written. They are deliberately content checks,
// not a check for a build id that the static site does not expose.
export const pageChecks = [
  {
    path: '/getting-started/quickstart/',
    markers: [
      'git clone --depth 1 --branch',
      'openflare-compose.tar.gz',
      'image-digests.txt.sigstore.json',
      'of-host',
      'sign-in form',
    ],
  },
  {
    path: '/guides/local-development/',
    markers: ['.of/', 'of-runtime-*', '--of-host-bin'],
  },
  {
    path: '/reference/cli/',
    markers: [
      'wrangler.config.ts',
      'of upgrade',
      '--site',
      'of login',
      'of whoami',
      'of kv namespace list',
      'of r2 object list',
      'of d1 migrations apply',
      'of queues list',
    ],
  },
]

export const maxProductionPageBytes = 2 * 1024 * 1024

const entityNames = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
])

export function htmlToText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (entity, body) => {
      const lower = body.toLowerCase()
      if (entityNames.has(lower)) return entityNames.get(lower)
      if (lower.startsWith('#x')) {
        const codepoint = Number.parseInt(lower.slice(2), 16)
        return Number.isSafeInteger(codepoint) && codepoint <= 0x10ffff
          ? String.fromCodePoint(codepoint)
          : entity
      }
      if (lower.startsWith('#')) {
        const codepoint = Number.parseInt(lower.slice(1), 10)
        return Number.isSafeInteger(codepoint) && codepoint <= 0x10ffff
          ? String.fromCodePoint(codepoint)
          : entity
      }
      return entity
    })
    .replace(/\s+/g, ' ')
}

function pageFilePath(root, pagePath) {
  return join(root, pagePath.replace(/^\/+|\/+$/g, ''), 'index.html')
}

async function readLocalPage(root, pagePath) {
  try {
    return { status: 200, text: htmlToText(await readFile(pageFilePath(root, pagePath), 'utf8')) }
  } catch (error) {
    return { status: 0, text: '', error: error instanceof Error ? error.message : String(error) }
  }
}

export async function readLimitedResponseText(response, maxBytes = maxProductionPageBytes) {
  if (!response.body) {
    const text = await response.text()
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`documentation page exceeded ${maxBytes} bytes`)
    }
    return text
  }

  const reader = response.body.getReader()
  const chunks = []
  let byteLength = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    byteLength += value.byteLength
    if (byteLength > maxBytes) {
      await reader.cancel()
      throw new Error(`documentation page exceeded ${maxBytes} bytes`)
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(byteLength)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

async function fetchProductionPage(origin, pagePath) {
  let status = 0
  try {
    const response = await fetch(new URL(pagePath, origin), {
      redirect: 'follow',
      signal: AbortSignal.timeout(10_000),
      headers: { 'user-agent': 'openflare-docs-deployment-check' },
    })
    status = response.status
    if (status !== 200) {
      await response.body?.cancel()
      return { status, text: '' }
    }
    return { status, text: htmlToText(await readLimitedResponseText(response)) }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { status: 0, text: '', error: status ? `after HTTP ${status}: ${detail}` : detail }
  }
}

export async function checkPages(readPage) {
  const failures = []
  for (const page of pageChecks) {
    const result = await readPage(page.path)
    if (result.status !== 200) {
      failures.push(
        `${page.path}: expected HTTP 200, got ${result.status || 'no response'}${result.error ? ` (${result.error})` : ''}`
      )
      continue
    }
    for (const marker of page.markers) {
      if (!result.text.includes(marker))
        failures.push(`${page.path}: missing marker ${JSON.stringify(marker)}`)
    }
  }
  return failures
}

function parseArgs(argv) {
  const options = { root: '', attempts: 12, delayMs: 10_000 }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--root') {
      options.root = argv[++index] ?? ''
      if (!options.root) throw new Error('--root requires a directory')
    } else if (arg === '--attempts') {
      options.attempts = Number.parseInt(argv[++index] ?? '', 10)
    } else if (arg === '--delay-ms') {
      options.delayMs = Number.parseInt(argv[++index] ?? '', 10)
    } else if (arg === '--help') {
      options.help = true
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (options.help) return options
  if (!Number.isSafeInteger(options.attempts) || options.attempts < 1) {
    throw new Error('--attempts must be a positive integer')
  }
  if (!Number.isSafeInteger(options.delayMs) || options.delayMs < 0) {
    throw new Error('--delay-ms must be a non-negative integer')
  }
  return options
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  if (options.help) {
    console.log(
      'usage: node scripts/check-docs-site-deployment.mjs [--root <dist-dir>] [--attempts n] [--delay-ms n]'
    )
    return 0
  }

  const target = options.root || productionOrigin
  const readPage = options.root
    ? (pagePath) => readLocalPage(options.root, pagePath)
    : (pagePath) => fetchProductionPage(productionOrigin, pagePath)

  let failures = []
  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    failures = await checkPages(readPage)
    if (failures.length === 0) {
      console.log(`documentation content verified at ${target} (${pageChecks.length} pages)`)
      return 0
    }
    if (options.root || attempt === options.attempts) break
    console.error(
      `documentation content check attempt ${attempt}/${options.attempts} found ${failures.length} failure(s); retrying`
    )
    await sleep(options.delayMs)
  }

  console.error(`documentation content check failed at ${target}:`)
  for (const failure of failures) console.error(`- ${failure}`)
  return 1
}

const invokedPath = process.argv[1] ? fileURLToPath(pathToFileURL(process.argv[1])) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  )
}
