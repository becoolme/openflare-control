// Guards the repository front door: both READMEs must route readers to the
// documentation site and identify docs-site/ as its source.
//
//   node --test scripts/test/readme-docs-front-door.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const docsUrl = 'https://docs.openflare.app'
const docsBadge = `[![Docs](https://img.shields.io/badge/docs-docs.openflare.app-f38020)](${docsUrl})`
const readmeFiles = ['README.md', 'README.zh-CN.md']

test('both READMEs link the public documentation near the top', () => {
  for (const file of readmeFiles) {
    const source = readFileSync(join(root, file), 'utf8')
    const frontMatter = source.split('\n').slice(0, 30).join('\n')

    assert.ok(frontMatter.includes(docsBadge), `${file} must show the documentation badge`)
    assert.match(
      frontMatter,
      /\*\*[^\n]*\[docs\.openflare\.app\]\(https:\/\/docs\.openflare\.app\)[^\n]*\*\*/,
      `${file} must show a prominent docs.openflare.app link`
    )
    assert.ok(
      frontMatter.includes('[`docs-site/`](docs-site/)'),
      `${file} must identify docs-site/ as the documentation source`
    )
  }
})

test('both READMEs list docs-site in the repository layout', () => {
  for (const file of readmeFiles) {
    const source = readFileSync(join(root, file), 'utf8')
    assert.match(
      source,
      /^\| `docs-site`\s*\|/m,
      `${file} must list docs-site in the repository layout table`
    )
  }
})
