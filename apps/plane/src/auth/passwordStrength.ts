/**
 * Password strength for console users: refuse passwords an attacker would
 * try first. Length alone is not enough (`password1234`, `qwertyuiop12` and
 * `aaaaaaaaaaaa` are all 12 characters), so after the length check a password
 * is reduced to its letters, with common character substitutions undone
 * (`p@ssw0rd` → `password`), and refused when what is left is a common
 * password or word, a keyboard or alphabet run, or one short chunk repeated,
 * once those words are taken out.
 *
 * The console keeps a copy of this check (apps/console/app/utils/passwordStrength.ts)
 * so the form can say what is wrong before it asks the plane; a console test
 * keeps the two word lists equal. The plane's answer is the one that counts.
 */

export const PASSWORD_MIN_LENGTH = 12
export const PASSWORD_MAX_LENGTH = 1024
/** Fewer different characters than this reads as a pattern, not a secret. */
export const PASSWORD_MIN_DISTINCT = 6

export type PasswordWeakness =
  'short' | 'long' | 'fewCharacters' | 'common' | 'containsLogin' | 'containsEmail'

// Common passwords and the words they are built from, lower-case letters
// only (digits and symbols are stripped before matching). Kept short on
// purpose: together with the run and repeat checks below it catches what
// breach lists show people actually choose.
// prettier-ignore
export const COMMON_PASSWORD_WORDS: readonly string[] = [
  'password', 'passwort', 'passw', 'pass', 'admin', 'administrator', 'root', 'user', 'login',
  'welcome', 'letmein', 'changeme', 'default', 'secret', 'master', 'super', 'superman',
  'batman', 'iloveyou', 'love', 'lover', 'loveme', 'trustno', 'monkey', 'dragon', 'shadow',
  'sunshine', 'princess', 'football', 'baseball', 'basketball', 'soccer', 'hockey', 'golf',
  'starwars', 'pokemon', 'naruto', 'killer', 'hunter', 'ranger', 'buster', 'tigger', 'ginger',
  'charlie', 'michael', 'jordan', 'jennifer', 'thomas', 'robert', 'daniel', 'andrew', 'joshua',
  'matthew', 'jessica', 'ashley', 'nicole', 'hannah', 'summer', 'winter', 'spring', 'autumn',
  'flower', 'cookie', 'cheese', 'chocolate', 'banana', 'orange', 'apple', 'pepper', 'coffee',
  'freedom', 'whatever', 'nothing', 'computer', 'internet', 'service', 'server', 'system',
  'access', 'office', 'company', 'business', 'manager', 'support', 'guest', 'test', 'tester',
  'testing', 'demo', 'example', 'sample', 'temp', 'temporary', 'hello', 'helloworld', 'world',
  'abc', 'qwerty', 'azerty', 'qwertz', 'asdf', 'zxcv', 'iloveu', 'baby', 'angel', 'blessed',
  'jesus', 'god', 'happy', 'lucky', 'magic', 'money', 'silver', 'golden', 'diamond', 'secure',
  'security', 'private', 'mypassword', 'mypass', 'openflare', 'cloudflare', 'console',
  'dashboard', 'database', 'postgres', 'mysql', 'oracle', 'ubuntu', 'linux', 'windows',
  'google', 'facebook', 'twitter', 'github', 'docker', 'kubernetes', 'mustang', 'ferrari',
  'porsche', 'mercedes', 'harley', 'corvette', 'yankees', 'liverpool', 'chelsea', 'arsenal',
  'barcelona', 'madrid', 'america', 'canada', 'london', 'paris', 'china', 'beijing', 'shanghai',
  'woaini', 'nihao', 'aini', 'wangyi', 'qq', 'taobao', 'baidu', 'zhang', 'wang', 'li', 'liu',
  'chen', 'yang', 'huang', 'zhao', 'zhou', 'wu', 'sun', 'ma', 'zhu', 'hu', 'lin', 'guo', 'he',
  'gao', 'luo', 'zheng', 'liang', 'xie', 'song', 'tang', 'xu', 'han', 'feng', 'deng', 'cao',
  'peng', 'zeng', 'xiao', 'tian', 'dong', 'yuan', 'pan', 'yu', 'jiang', 'cai', 'jia', 'ding',
  'wei', 'xue', 'ye', 'yan', 'shen', 'qiu', 'lu', 'wan', 'ren', 'fang', 'shi',
]

// Runs people type: alphabet, digits, keyboard rows and columns. A part of
// any of these, forwards or backwards, counts as a run.
const RUNS: readonly string[] = [
  'abcdefghijklmnopqrstuvwxyz',
  '01234567890',
  'qwertyuiop',
  'asdfghjkl',
  'zxcvbnm',
  'azertyuiop',
  'qwertzuiop',
  'qazwsxedcrfvtgbyhnujmikolp',
  '1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p',
  'zaq1xsw2cde3vfr4bgt5nhy6mju7',
  '1q2w3e4r5t6y7u8i9o0p',
  'q1w2e3r4t5y6u7i8o9p0',
  'a1b2c3d4e5f6g7h8i9j0',
]

const LEET: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
  '9': 'g',
  '@': 'a',
  $: 's',
  '!': 'i',
  '|': 'l',
  '+': 't',
}

/** Words longest first, so `password` is taken out before `pass`. Words of
 * one or two letters only count when they are all that is left. */
const WORDS_LONGEST_FIRST = [...new Set(COMMON_PASSWORD_WORDS)].sort((a, b) => b.length - a.length)
const COMMON = new Set(COMMON_PASSWORD_WORDS)

function isRun(text: string): boolean {
  if (text.length < 3) return text.length === 0
  return RUNS.some((run) => run.includes(text) || [...run].reverse().join('').includes(text))
}

/** `abcabcabc`, `aaaa`, `1212121212`: one chunk of up to a third of the text
 * repeated. */
function isRepeat(text: string): boolean {
  for (let size = 1; size <= Math.floor(text.length / 2); size++) {
    if (text.length % size !== 0) continue
    if (text.slice(0, size).repeat(text.length / size) === text) return true
  }
  return false
}

/** Take common words (of three letters or more) out of `letters` and say
 * whether anything hard to guess is left. */
function onlyPredictable(letters: string): boolean {
  if (COMMON.has(letters) || isRun(letters) || isRepeat(letters)) return true
  let rest = letters
  for (const word of WORDS_LONGEST_FIRST) {
    if (word.length < 3) continue
    rest = rest.split(word).join('')
  }
  if (rest.length === letters.length) return false
  return rest.length < 4 || COMMON.has(rest) || isRun(rest) || isRepeat(rest)
}

function letterForms(password: string): string[] {
  const lower = password.toLowerCase()
  // Letters of any script stay: a passphrase in another alphabet is not
  // reduced to nothing.
  const lettersOnly = lower.replace(/[^\p{L}]/gu, '')
  const unLeet = [...lower]
    .map((ch) => LEET[ch] ?? ch)
    .join('')
    .replace(/[^\p{L}]/gu, '')
  return [...new Set([lettersOnly, unLeet])]
}

/** Why a new password is too weak, or null when it is acceptable. `login` and
 * `email` are the account's, when known: a password built on them is the
 * first thing an attacker who knows the account tries. */
export function passwordWeakness(
  password: string,
  context: { login?: string; email?: string } = {}
): PasswordWeakness | null {
  if (password.length < PASSWORD_MIN_LENGTH) return 'short'
  if (password.length > PASSWORD_MAX_LENGTH) return 'long'
  const lower = password.toLowerCase()
  const login = context.login?.toLowerCase() ?? ''
  if (login.length >= 3 && lower.includes(login)) return 'containsLogin'
  const mailbox = context.email?.toLowerCase().split('@')[0] ?? ''
  if (mailbox.length >= 4 && lower.includes(mailbox)) return 'containsEmail'
  if (new Set(lower).size < PASSWORD_MIN_DISTINCT) return 'fewCharacters'
  // Digits and symbols only (`1234567890!!`): nothing but a run or a repeat
  // is accepted below, so look at the raw text too.
  const compact = lower.replace(/\s+/g, '')
  if (isRun(compact) || isRepeat(compact)) return 'common'
  if (letterForms(password).some(onlyPredictable)) return 'common'
  return null
}

const MESSAGES: Record<PasswordWeakness, string> = {
  short: `Use at least ${PASSWORD_MIN_LENGTH} characters`,
  long: 'Password is too long',
  fewCharacters: 'Use more different characters',
  common: 'This password is too common or predictable; use a longer phrase that is hard to guess',
  containsLogin: 'The password must not contain the login',
  containsEmail: 'The password must not contain the email address',
}

export function passwordWeaknessMessage(weakness: PasswordWeakness): string {
  return MESSAGES[weakness]
}
