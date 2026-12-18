#!/usr/bin/env tsx
import { main } from './lib/audit-catches.mjs'

process.exitCode = await main()
