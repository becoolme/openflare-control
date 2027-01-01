/**
 * Management API for certificates imported from a Traefik ACME store.
 *
 * `POST /api/v1/certificates/import` accepts the acme.json document as the
 * raw request body, so the installer can stream the operator's file without
 * re-encoding it into JSON. `GET /api/v1/certificates` is metadata-only;
 * certificate and private-key bytes are never returned there. The cell-scoped
 * endpoint is consumed by the trusted tls-materializer and is deliberately
 * excluded from the public OpenAPI document.
 */
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { auditHint } from '../audit.js'
import {
  AcmeImportError,
  MAX_ACME_JSON_BYTES,
  importAcmeJson,
  listCertificates,
  parseCertificateTakeoverDays,
  servedCertificates,
} from '../certificateStore.js'
import { type AdminDeps, normalizeHostname, parse, readBody } from './context.js'

export const importAcmeJsonQuery = z.object({
  dryRun: z.enum(['0', '1', 'true', 'false']).optional(),
  hostnames: z.string().max(16_384).optional(),
})

function importHostnames(c: {
  req: {
    queries: (key: string) => string[] | undefined
    query: (key: string) => string | undefined
  }
}): string[] {
  const values = [...(c.req.queries('hostname') ?? [])]
  const list = c.req.query('hostnames')
  if (list) values.push(...list.split(','))
  const normalized = new Set<string>()
  for (const value of values) {
    for (const part of value.split(',')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      normalized.add(normalizeHostname(trimmed))
    }
  }
  if (normalized.size > 500) {
    throw new OfControlError(400, 'at most 500 configured hostnames may be supplied')
  }
  return [...normalized]
}

export function registerCertificates(app: Hono, deps: AdminDeps): void {
  const takeoverDays = deps.certificateTakeoverDays ?? parseCertificateTakeoverDays()

  app.get('/api/v1/certificates', async (c) => {
    const certificates = await listCertificates(deps.pool, { takeoverDays })
    return c.json({ data: { certificates, renewalTakeoverDays: takeoverDays } })
  })

  app.post('/api/v1/certificates/import', async (c) => {
    const query = parse(importAcmeJsonQuery, {
      dryRun: c.req.query('dryRun'),
      hostnames: c.req.query('hostnames'),
    })
    const dryRun = query.dryRun === '1' || query.dryRun === 'true'
    const hostnames = importHostnames(c)
    const acmeJson = (await readBody(c, MAX_ACME_JSON_BYTES)).toString('utf8')
    if (acmeJson.trim() === '') {
      throw new OfControlError(
        400,
        'request body must be the acme.json document',
        'OF_ACME_IMPORT_EMPTY'
      )
    }
    let report
    try {
      report = await importAcmeJson(
        { pool: deps.pool, secrets: deps.secrets },
        { acmeJson, hostnames, dryRun, takeoverDays }
      )
    } catch (error) {
      if (error instanceof AcmeImportError) {
        throw new OfControlError(400, error.message, 'OF_ACME_IMPORT_INVALID')
      }
      throw error
    }
    auditHint(c, {
      details: {
        dryRun,
        imported: report.imported.length,
        skipped: report.skipped.length + report.invalid.length,
        hostnames: hostnames.length,
      },
    })
    return c.json({ data: report })
  })

  /**
   * Private key material consumed by the cell-side tls-materializer. Unlike
   * the import/list routes this one is excluded from the public OpenAPI
   * document and from the agent-facing MCP surface.
   */
  app.get('/api/v1/cells/:cellId/certificates', async (c) => {
    const certificates = await servedCertificates(deps.pool, deps.secrets, { takeoverDays })
    return c.json({
      data: {
        certificates: certificates.map((certificate) => ({
          fingerprint: certificate.fingerprint,
          hostnames: certificate.hostnames,
          certificatePem: certificate.certificatePem,
          privateKeyPem: certificate.privateKeyPem,
          notBefore: certificate.notBefore.toISOString(),
          notAfter: certificate.notAfter.toISOString(),
        })),
        renewalTakeoverDays: takeoverDays,
      },
    })
  })
}
