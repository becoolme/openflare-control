import { describe, expect, it } from 'vitest'
import { passwordWeakness } from './passwordStrength.js'

describe('passwordWeakness', () => {
  it.each([
    ['short1!', 'short'],
    ['x'.repeat(1025), 'long'],
    ['password1234', 'common'],
    ['Password2024!', 'common'],
    ['P@ssw0rd2024!', 'common'],
    ['qwertyuiop12', 'common'],
    ['1qaz2wsx3edc', 'common'],
    ['123456789012', 'common'],
    ['abcdefghijklm', 'common'],
    ['iloveyou1314520', 'common'],
    ['adminadmin123', 'common'],
    ['welcome123456', 'common'],
    ['openflare2025!', 'common'],
    ['woaini5201314', 'common'],
    ['aaaaaaaaaaaa', 'fewCharacters'],
    ['abababababab', 'fewCharacters'],
    ['abc123abc123abc', 'common'],
    ['summerwinterspring', 'common'],
  ])('refuses %s (%s)', (password, weakness) => {
    expect(passwordWeakness(password)).toBe(weakness)
  })

  it('refuses a password built on the login or the mailbox', () => {
    expect(passwordWeakness('alice-is-my-secret!', { login: 'alice' })).toBe('containsLogin')
    expect(passwordWeakness('jdoe.finance.2025', { email: 'JDoe@example.com' })).toBe(
      'containsEmail'
    )
  })

  it.each([
    'a perfectly fine passphrase',
    'correct horse battery staple',
    'Tr0ub4dor&3-violet-lamp',
    '8#2kQ!9@xV$1zm',
    'mountain kettle orbit 42',
    'горный чайник вечер',
  ])('accepts %s', (password) => {
    expect(passwordWeakness(password, { login: 'bob', email: 'bob@example.com' })).toBeNull()
  })
})
