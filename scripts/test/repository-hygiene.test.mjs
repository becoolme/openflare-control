import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const root = join(import.meta.dirname, '..', '..')
const read = (relative) => readFileSync(join(root, relative), 'utf8')
const internalAgentDir = ['super', 'powers'].join('')

test('internal agent working files are removed and ignored', () => {
  assert.equal(existsSync(join(root, 'docs', internalAgentDir)), false)
  assert.match(read('.gitignore'), new RegExp(`docs/${internalAgentDir}/`))
})

test('packages and workspace manifests declare and ship the MIT license', () => {
  const rootLicense = read('LICENSE')
  assert.equal(read('packages/control/LICENSE'), rootLicense)
  for (const manifest of [
    'package.json',
    'docs-site/package.json',
    'packages/control/package.json',
  ]) {
    const pkg = JSON.parse(read(manifest))
    assert.equal(pkg.license, 'MIT', `${manifest} must declare the MIT license`)
  }
})

test('contributor templates exist and describe the private vulnerability channel', () => {
  for (const file of [
    '.github/CODEOWNERS',
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.github/ISSUE_TEMPLATE/config.yml',
    '.github/ISSUE_TEMPLATE/bug_report.yml',
    '.github/ISSUE_TEMPLATE/feature_request.yml',
  ]) {
    assert.ok(existsSync(join(root, file)), `${file} must exist`)
  }

  const config = parse(read('.github/ISSUE_TEMPLATE/config.yml'))
  assert.ok(
    config.contact_links.some(
      (link) => link.url === 'https://github.com/becoolme/openflare-control/security/advisories/new'
    ),
    'issue chooser must link to private vulnerability reporting'
  )
  for (const file of [
    '.github/ISSUE_TEMPLATE/bug_report.yml',
    '.github/ISSUE_TEMPLATE/feature_request.yml',
  ]) {
    const template = parse(read(file))
    assert.ok(template.name && template.description && Array.isArray(template.body))
    assert.ok(template.body.length > 0)
  }

  const prTemplate = read('.github/PULL_REQUEST_TEMPLATE.md')
  for (const heading of ['Summary', 'Why', 'Changes', 'Test plan', 'Notes']) {
    assert.match(prTemplate, new RegExp(`^## ${heading}$`, 'm'))
  }
})
