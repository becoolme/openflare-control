import { validVrtCronExpression } from 'openflare-control'

const months = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ')
const weekdays = 'SUN MON TUE WED THU FRI SAT'.split(' ')
const dayMs = 86_400_000

// Mirrors cell-controller/src/cron.rs. Precompute allowed values so even a
// leap-day expression searches dates instead of inspecting millions of minutes.
function expand(parts: string[], low: number, high: number, names: string[] = []) {
  const values = new Set<number>()
  const atom = (text: string) => (names.includes(text) ? names.indexOf(text) + low : Number(text))
  for (const part of parts) {
    const [range, stride = '1'] = part.split('/')
    const [start, end] = range!.split('-')
    const first = start === '*' ? low : atom(start!)
    let last = start === '*' ? high : end ? atom(end) : first
    if (names === weekdays && end === 'SUN' && first > 1) last = 8
    for (let n = first; n <= last; n += Number(stride))
      values.add(n === 8 && names === weekdays ? 1 : n)
  }
  return [...values].sort((a, b) => a - b)
}
function nearestWorkday(year: number, month: number, day: number, last: number) {
  if (day > last) return 0
  const weekday = new Date(Date.UTC(year, month, day)).getUTCDay()
  if (weekday === 6) return day === 1 ? 3 : day - 1
  if (weekday === 0) return day === last ? day - 2 : day + 1
  return day
}
export function nextCronTimes(expression: string, now: number): string[] {
  if (!validVrtCronExpression(expression)) throw new Error('Invalid cron expression')
  const fields = expression
    .toUpperCase()
    .trim()
    .split(/\s+/)
    .map((f) => f.split(','))
  const minutes = expand(fields[0]!, 0, 59)
  const hours = expand(fields[1]!, 0, 23)
  const dom = fields[2]!
  const month = expand(fields[3]!, 1, 12, months)
  const dow = fields[4]!
  const ordinaryDom = expand(
    dom.filter((p) => !/[LW]/.test(p)),
    1,
    31
  )
  const specialDom = dom.filter((p) => /[LW]/.test(p))
  const ordinaryDow = expand(
    dow.filter((p) => !p.endsWith('L') && !p.includes('#')),
    1,
    7,
    weekdays
  )
  const specialDow = dow
    .filter((p) => p.endsWith('L') || p.includes('#'))
    .map((part) => {
      const [day, nth] = part.replace(/L$/, '').split('#')
      return { weekday: expand([day!], 1, 7, weekdays)[0], nth: Number(nth) || null }
    })
  const eitherDay = !dom[0]!.startsWith('*') && !dow[0]!.startsWith('*')
  const start = Math.floor(now / dayMs) * dayMs
  const found: string[] = []
  for (let at = start; at < start + 8 * 366 * dayMs; at += dayMs) {
    const date = new Date(at)
    const m = date.getUTCMonth()
    if (!month.includes(m + 1)) continue
    const year = date.getUTCFullYear()
    const day = date.getUTCDate()
    const weekday = date.getUTCDay() + 1
    const last = new Date(Date.UTC(year, m + 1, 0)).getUTCDate()
    const dayMatches =
      ordinaryDom.includes(day) ||
      specialDom.some((p) =>
        p === 'L'
          ? day === last
          : day === nearestWorkday(year, m, p === 'LW' ? last : Number(p.slice(0, -1)), last)
      )
    const weekdayMatches =
      ordinaryDow.includes(weekday) ||
      specialDow.some(
        (p) =>
          weekday === p.weekday && (p.nth === null ? day + 7 > last : p.nth === Math.ceil(day / 7))
      )
    if (!(eitherDay ? dayMatches || weekdayMatches : dayMatches && weekdayMatches)) continue
    for (const h of hours)
      for (const min of minutes) {
        const time = at + h * 3_600_000 + min * 60_000
        if (time <= now) continue
        found.push(new Date(time).toISOString())
        if (found.length === 3) return found
      }
  }
  return found
}
