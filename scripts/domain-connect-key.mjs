#!/usr/bin/env node
/**
 * Domain Connect signing key helper.
 *
 * Generates the RSA keypair used to sign synchronous apply URLs, or prints the
 * public-key TXT records for an existing private key. Records are split so each
 * character-string stays inside the DNS 255-byte limit; providers reassemble
 * them by the `p` index.
 *
 * Usage:
 *   node scripts/domain-connect-key.mjs generate --out ./domain-connect.pem
 *   node scripts/domain-connect-key.mjs generate --out ./key.pem \
 *     --key-name _dcpubkeyv1 --domain domainconnect.example.com
 *   node scripts/domain-connect-key.mjs records --key ./domain-connect.pem
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'

const MAX_TXT_LENGTH = 255

function usage(message) {
  if (message) console.error(`error: ${message}`)
  console.error('usage: domain-connect-key.mjs <generate|records> [options]')
  process.exit(message ? 1 : 0)
}

function option(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

function publicKeyRecords(privateKeyPem) {
  const data = createPublicKey(createPrivateKey(privateKeyPem))
    .export({ type: 'spki', format: 'der' })
    .toString('base64')
  const records = []
  let offset = 0
  let index = 1
  while (offset < data.length) {
    const prefix = `p=${index},a=RS256,d=`
    const size = Math.min(MAX_TXT_LENGTH - prefix.length, data.length - offset)
    records.push(prefix + data.slice(offset, offset + size))
    offset += size
    index += 1
  }
  return records
}

function printRecords(privateKeyPem, keyName, domain) {
  const records = publicKeyRecords(privateKeyPem)
  const host = domain ? `${keyName}.${domain}` : undefined
  console.log(host ? `Publish these TXT records at ${host}:` : 'Publish these TXT records:')
  for (const record of records) console.log(record)
  if (records.length > 1) {
    console.log(`\nThe key spans ${records.length} records. Publish all of them at the same name.`)
  }
  return records
}

const [command, ...args] = process.argv.slice(2)
if (command === 'generate') {
  const bits = Number(option(args, '--bits') ?? 2048)
  if (!Number.isInteger(bits) || bits < 2048 || bits > 8192) {
    usage('--bits must be an integer between 2048 and 8192')
  }
  const out = option(args, '--out')
  const keyName = option(args, '--key-name') ?? '_dcpubkeyv1'
  const domain = option(args, '--domain')
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: bits })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  if (out) {
    // Exclusive creation at 0600: the mode applies at open time, so the key
    // never sits in a permissively-moded file waiting for a chmod, and 'wx'
    // refuses pre-existing paths — including planted symlinks — instead of
    // truncating or following them. A pre-existing key is never overwritten
    // silently; rotating means deleting the old file deliberately first.
    try {
      writeFileSync(out, pem, { mode: 0o600, flag: 'wx' })
    } catch (error) {
      if (error && error.code === 'EEXIST') {
        usage(`${out} already exists; remove it deliberately before generating a replacement key`)
      }
      throw error
    }
    console.log(`Wrote a ${bits}-bit RSA private key to ${out} (mode 0600).`)
    console.log('Mount it into the plane as PLANE_DOMAIN_CONNECT_PRIVATE_KEY_FILE.\n')
  } else {
    console.log('Generated private key (store this secret; it is not recoverable):\n')
    console.log(pem)
  }
  printRecords(pem, keyName, domain)
} else if (command === 'records') {
  const keyFile = option(args, '--key')
  if (!keyFile) usage('records requires --key <private-key-file>')
  const pem = readFileSync(keyFile, 'utf8')
  const keyName = option(args, '--key-name') ?? '_dcpubkeyv1'
  const domain = option(args, '--domain')
  printRecords(pem, keyName, domain)
} else {
  usage(command ? `unknown command ${command}` : undefined)
}
