/** Conservative SQL safety inspection for the D1 console.
 *
 *  This is not a SQLite parser and it is not a security boundary: its job is
 *  to recognize the common destructive shapes before the console submits
 *  them, without being fooled by comments, strings or quoted identifiers.
 *  Anything ambiguous is treated as a write for auto-run purposes. */

export type D1DestructiveKind = 'drop' | 'delete' | 'truncate' | 'updateWithoutWhere'

export interface D1SqlSafety {
  /** Destructive statement shapes found anywhere in the submission. */
  destructiveKinds: D1DestructiveKind[]
  /** True only when every statement is plainly read-only (SELECT/VALUES or
   *  EXPLAIN). Writes, pragmas and unparseable text are false. */
  readOnly: boolean
}

type TokenKind = 'word' | 'quoted' | 'literal' | 'symbol'
interface Token {
  kind: TokenKind
  text: string
  /** Parenthesis depth at the token, relative to the start of its statement. */
  depth: number
}

const isWordStart = (ch: string) => /[A-Za-z_]/.test(ch)
const isWordChar = (ch: string) => /[A-Za-z0-9_$]/.test(ch)

function consumeQuoted(sql: string, start: number, end: string): number {
  let i = start + end.length
  if (end === ']') {
    const close = sql.indexOf(']', i)
    return close === -1 ? sql.length : close + 1
  }
  while (i < sql.length) {
    if (sql.startsWith(end, i)) {
      // SQL string/identifier escaping is a doubled quote character. A pair
      // stays inside the quoted token; a single one terminates it.
      if (end.length === 1 && sql.startsWith(end + end, i)) {
        i += 2
        continue
      }
      return i + end.length
    }
    i++
  }
  return sql.length
}

/** Lex enough SQLite syntax for safety inspection. Quoted text and comments
 *  never become keyword tokens. Parenthesis depth is tracked while scanning;
 *  statement splitting happens afterwards, so a negative depth can only come
 *  from invalid SQL and simply makes that statement non-read-only. */
function lexSql(sql: string): Token[] {
  const tokens: Token[] = []
  let depth = 0
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i + 2)
      i = end === -1 ? sql.length : end + 1
      continue
    }
    if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2)
      i = end === -1 ? sql.length : end + 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const close = consumeQuoted(sql, i, ch)
      tokens.push({ kind: ch === "'" ? 'literal' : 'quoted', text: sql.slice(i, close), depth })
      i = close
      continue
    }
    if (ch === '[') {
      const close = consumeQuoted(sql, i, ']')
      tokens.push({ kind: 'quoted', text: sql.slice(i, close), depth })
      i = close
      continue
    }
    if (isWordStart(ch)) {
      let end = i + 1
      while (end < sql.length && isWordChar(sql[end]!)) end++
      tokens.push({ kind: 'word', text: sql.slice(i, end).toLowerCase(), depth })
      i = end
      continue
    }
    if (/[0-9]/.test(ch)) {
      let end = i + 1
      while (end < sql.length && /[A-Za-z0-9_.]/.test(sql[end]!)) end++
      tokens.push({ kind: 'literal', text: sql.slice(i, end), depth })
      i = end
      continue
    }
    tokens.push({ kind: 'symbol', text: ch, depth })
    if (ch === '(') depth++
    else if (ch === ')') depth--
    i++
  }
  return tokens
}

function splitStatements(tokens: Token[]): Token[][] {
  const statements: Token[][] = []
  let current: Token[] = []
  for (const token of tokens) {
    if (token.kind === 'symbol' && token.text === ';') {
      if (current.length) statements.push(current)
      current = []
    } else {
      current.push(token)
    }
  }
  if (current.length) statements.push(current)
  return statements
}

function skipBalanced(tokens: Token[], openIndex: number): number | null {
  if (tokens[openIndex]?.kind !== 'symbol' || tokens[openIndex]?.text !== '(') return null
  const base = tokens[openIndex]!.depth
  for (let i = openIndex + 1; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token.kind === 'symbol' && token.text === ')' && token.depth === base + 1) return i + 1
  }
  return null
}

const MAIN_KEYWORDS = new Set(['select', 'insert', 'update', 'delete', 'values'])

/** Return the keyword that starts the statement's outermost operation. WITH
 *  bodies are skipped structurally so the main INSERT/UPDATE/DELETE/SELECT is
 *  the answer rather than a keyword inside a CTE. Null means the shape was
 *  not recognized; callers treat it as a write. */
function mainKeyword(statement: Token[]): { keyword: string; index: number } | null {
  const firstIndex = statement.findIndex((token) => token.kind === 'word')
  if (firstIndex === -1) return null
  const first = statement[firstIndex]!
  if (first.text === 'explain') return { keyword: 'explain', index: firstIndex }
  if (first.text !== 'with') return { keyword: first.text, index: firstIndex }

  let i = firstIndex + 1
  if (statement[i]?.kind === 'word' && statement[i]?.text === 'recursive') i++
  // Parse the repeated `name [(columns)] AS [NOT] [MATERIALIZED] (select)`
  // shape. Any deviation is invalid or unusual SQL; refusing to classify it
  // as read-only is the safe outcome.
  for (;;) {
    if (!statement[i] || (statement[i]!.kind !== 'word' && statement[i]!.kind !== 'quoted'))
      return null
    i++
    if (statement[i]?.kind === 'symbol' && statement[i]?.text === '(') {
      const columnsEnd = skipBalanced(statement, i)
      if (columnsEnd !== null && statement[columnsEnd]?.text === 'as') i = columnsEnd
    }
    if (statement[i]?.kind !== 'word' || statement[i]?.text !== 'as') return null
    i++
    if (statement[i]?.kind === 'word' && statement[i]?.text === 'not') i++
    if (statement[i]?.kind === 'word' && statement[i]?.text === 'materialized') i++
    const bodyEnd = skipBalanced(statement, i)
    if (bodyEnd === null) return null
    i = bodyEnd
    if (statement[i]?.kind === 'symbol' && statement[i]?.text === ',') {
      i++
      continue
    }
    break
  }
  const main = statement[i]
  if (main?.kind !== 'word' || !MAIN_KEYWORDS.has(main.text)) return null
  return { keyword: main.text, index: i }
}

function updateHasWhere(statement: Token[], updateIndex: number): boolean {
  const baseDepth = statement[updateIndex]!.depth
  for (let i = updateIndex + 1; i < statement.length; i++) {
    const token = statement[i]!
    if (token.depth < baseDepth) break
    if (token.depth === baseDepth && token.kind === 'word' && token.text === 'where') return true
  }
  return false
}

function destructiveInStatement(statement: Token[]): D1DestructiveKind[] {
  const main = mainKeyword(statement)
  if (!main) return []
  if (main.keyword === 'drop') return ['drop']
  if (main.keyword === 'alter') {
    const baseDepth = statement[main.index]!.depth
    const dropsColumn = statement.some(
      (token, index) =>
        index > main.index &&
        token.depth === baseDepth &&
        token.kind === 'word' &&
        token.text === 'drop'
    )
    if (dropsColumn) return ['drop']
  }
  if (main.keyword === 'delete') return ['delete']
  if (main.keyword === 'truncate') return ['truncate']
  if (main.keyword === 'update' && !updateHasWhere(statement, main.index))
    return ['updateWithoutWhere']
  return []
}

/** Inspect one SQL submission, which may contain several statements. */
export function inspectD1SqlSafety(sql: string): D1SqlSafety {
  const statements = splitStatements(lexSql(sql))
  const destructiveKinds = new Set<D1DestructiveKind>()
  let readOnly = statements.length > 0
  for (const statement of statements) {
    for (const kind of destructiveInStatement(statement)) destructiveKinds.add(kind)
    const main = mainKeyword(statement)
    if (!main || !['select', 'values', 'explain'].includes(main.keyword)) readOnly = false
  }
  return {
    destructiveKinds: ['drop', 'delete', 'truncate', 'updateWithoutWhere'].filter((kind) =>
      destructiveKinds.has(kind as D1DestructiveKind)
    ) as D1DestructiveKind[],
    readOnly,
  }
}
