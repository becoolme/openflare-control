import { describe, expect, it } from 'vitest'
import { dockerfileExposePort, isAppBuildReadableFile } from '../src/index.js'

describe('dockerfileExposePort', () => {
  it('uses the first literal port exposed by the final stage', () => {
    expect(
      dockerfileExposePort(
        ['FROM node:22 AS build', 'EXPOSE 3000', 'FROM node:22', 'EXPOSE 8080/tcp 8443'].join('\n')
      )
    ).toBe(8080)
  })

  it('follows line continuations and ignores comments', () => {
    expect(
      dockerfileExposePort(['FROM nginx:alpine', '# EXPOSE 80', 'EXPOSE \\', '  4321'].join('\n'))
    ).toBe(4321)
  })

  it('does not guess a port from variables or invalid values', () => {
    expect(dockerfileExposePort('FROM node:22\nEXPOSE $PORT\nEXPOSE 70000')).toBeNull()
  })

  it('returns null without an EXPOSE instruction', () => {
    expect(dockerfileExposePort('FROM scratch\nCMD ["/app"]')).toBeNull()
  })
})

describe('isAppBuildReadableFile', () => {
  it('admits only the detector allowlist', () => {
    expect(isAppBuildReadableFile('package.json')).toBe(true)
    expect(isAppBuildReadableFile('next.config.mjs')).toBe(true)
    expect(isAppBuildReadableFile('go.mod')).toBe(true)
    expect(isAppBuildReadableFile('src/index.ts')).toBe(false)
    expect(isAppBuildReadableFile('.env')).toBe(false)
  })
})
