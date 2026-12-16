/** Operator CLI for the explicit hostname uniqueness migration. */
import { Pool } from 'pg'
import {
  formatHostnameMigrationIssues,
  inspectHostnameMigration,
  migrateHostnameUniqueness,
  type HostnameMigrationPlan,
} from './hostnameMigration.js'

const args = new Set(process.argv.slice(2))
const apply = args.has('--apply')
args.delete('--apply')
if (args.size > 0) {
  console.error(
    `usage: node dist/migrateHostnames.js [--apply]; unknown argument(s): ${[...args].join(' ')}`
  )
  process.exit(2)
}

const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is required')
  process.exit(2)
}

function printPlan(label: string, plan: HostnameMigrationPlan): void {
  console.log(
    `${label}: rows=${plan.totalRows} uniqueIndex=${plan.indexPresent ? 'present' : 'missing'} ready=${plan.ready ? 'yes' : 'no'}`
  )
  const issues = formatHostnameMigrationIssues(plan, 50)
  if (issues !== 'no blocking hostname issues') console.log(issues)
}

const pool = new Pool({ connectionString: url })
try {
  if (!apply) {
    const plan = await inspectHostnameMigration(pool)
    printPlan('hostname migration check', plan)
    if (!plan.indexPresent || !plan.ready || plan.updates.length > 0) {
      console.error('resolve duplicate/invalid rows if reported, then run with --apply')
      process.exitCode = 1
    }
  } else {
    const result = await migrateHostnameUniqueness(pool)
    printPlan('hostname migration before', result.before)
    printPlan('hostname migration after', result.after)
    if (result.status === 'blocked') {
      console.error('hostname migration blocked; no rows were changed')
      process.exitCode = 1
    } else {
      console.log(`hostname migration ${result.status}`)
    }
  }
} finally {
  await pool.end()
}
