/**
 * Recorded-response fixture writer shared by the console real-backend e2e
 * suites, split out of e2e.backend.test.ts under the shrink-only file-size
 * budget. Every fixture keeps the same envelope so the contract fixtures can
 * be compared across resources.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function writeRecordedListFixture(
  fixtureFile: string,
  operation: string,
  response: { status: number; body: unknown }
): Promise<void> {
  await mkdir(join(process.cwd(), '../../contract/fixtures/console'), { recursive: true })
  await writeFile(
    join(process.cwd(), `../../contract/fixtures/console/${fixtureFile}`),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        operation,
        source: 'real Plane through real Console authenticated proxy',
        recordedAt: new Date().toISOString(),
        redaction:
          'test fixture identifiers are synthetic e2e values; secrets are absent by contract',
        response: { status: response.status, body: response.body },
      },
      null,
      2
    )}
`
  )
}
