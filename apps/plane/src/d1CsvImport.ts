/** Streaming CSV → SQL conversion for D1 table imports.
 *
 * The conversion is deliberately schema-noninferring: CSV input is UTF-8
 * text, the first record is a required column-name header, and every field is
 * emitted as a SQL TEXT literal unless the caller explicitly configured a
 * NULL marker. No value-dependent type inference ever inspects numeric-looking
 * input. SQLite's normal column-affinity rules apply when the generated INSERT
 * executes, exactly as they do for a hand-written `INSERT ... VALUES('...')`.
 *
 * Rows stream through a small lexer/serializer pipeline: the artifact byte
 * cap may be hundreds of MiB, so neither the input nor the generated script
 * is buffered wholesale. Header fields are the only values materialized in
 * full (bounded below); data fields stream into escaped SQL literals.
 */
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'

export const D1_CSV_MAX_COLUMNS = 2000
export const D1_CSV_MAX_IDENTIFIER_CHARS = 256
export const D1_CSV_MAX_NULL_MARKER_CHARS = 128

export class D1CsvImportError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string,
    message: string
  ) {
    super(message)
    this.name = 'D1CsvImportError'
  }
}

const invalid = (code: string, message: string): D1CsvImportError =>
  new D1CsvImportError(400, code, message)

export function validD1CsvIdentifier(value: string): boolean {
  return (
    value.length >= 1 && value.length <= D1_CSV_MAX_IDENTIFIER_CHARS && !value.includes('\u0000')
  )
}

const quoteIdentifier = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`
const quoteText = (text: string): string => text.replaceAll("'", "''")

interface CsvEventSink {
  startField(): void
  fieldText(text: string): void
  endField(): void
  endRow(): void
}

/** Incremental RFC-4180-style lexer over arbitrary text chunk boundaries.
 * Quoted fields may contain commas, CR/LF newlines and doubled quotes. CR,
 * LF and CRLF are accepted as record separators (a lenient superset of the
 * RFC's CRLF); a closing quote must be followed by a comma, separator or EOF.
 */
class StreamingCsvParser {
  private state: 'start' | 'unquoted' | 'quoted' | 'closing-quote' = 'start'
  private inRecord = false
  private fieldOpen = false
  private skipLf = false
  private recordNumber = 1

  constructor(private readonly sink: CsvEventSink) {}

  private parseError(message: string): never {
    throw invalid('OF_D1_CSV_PARSE', `CSV record ${this.recordNumber}: ${message}`)
  }

  private startField(): void {
    this.inRecord = true
    this.fieldOpen = true
    this.sink.startField()
  }

  private endField(): void {
    if (!this.fieldOpen) this.parseError('internal lexer state error')
    this.sink.endField()
    this.fieldOpen = false
  }

  private endRow(separator: '\n' | '\r'): void {
    this.sink.endRow()
    this.inRecord = false
    this.recordNumber += 1
    this.skipLf = separator === '\r'
  }

  private newline(ch: '\n' | '\r'): void {
    if (this.state === 'start') {
      // A newline at the start of a record is one empty field, not a
      // zero-column row. EOF immediately after a row separator does not reach
      // here, so a normally terminated file does not gain a phantom row.
      this.startField()
      this.endField()
      this.endRow(ch)
      return
    }
    if (this.state === 'unquoted' || this.state === 'closing-quote') {
      this.endField()
      this.endRow(ch)
      this.state = 'start'
      return
    }
    this.parseError('internal lexer state error')
  }

  push(text: string): void {
    const consume = (ch: string): void => {
      if (this.skipLf) {
        this.skipLf = false
        if (ch === '\n') return
      }
      if (this.state === 'quoted') {
        if (ch === '"') {
          this.state = 'closing-quote'
        } else {
          this.sink.fieldText(ch)
        }
        return
      }
      if (this.state === 'closing-quote') {
        if (ch === '"') {
          this.sink.fieldText('"')
          this.state = 'quoted'
        } else if (ch === ',') {
          this.endField()
          this.state = 'start'
        } else if (ch === '\n' || ch === '\r') {
          this.newline(ch)
        } else {
          this.parseError('unexpected character after a closing quote')
        }
        return
      }
      if (ch === '\n' || ch === '\r') {
        this.newline(ch)
        return
      }
      if (ch === ',') {
        if (this.state === 'start') {
          // An empty unquoted field between two commas (or at row start).
          this.startField()
          this.endField()
        } else {
          this.endField()
          this.state = 'start'
        }
        return
      }
      if (this.state === 'start') {
        if (ch === '"') {
          this.startField()
          this.state = 'quoted'
        } else {
          this.startField()
          this.sink.fieldText(ch)
          this.state = 'unquoted'
        }
        return
      }
      // Unquoted state: a double quote is only legal as the first byte of a
      // quoted field. Rejecting it here is stricter than some consumers but
      // never guesses whether it was meant as data or malformed quoting.
      if (ch === '"') this.parseError('unexpected quote in an unquoted field')
      this.sink.fieldText(ch)
    }

    // Delimiters are ASCII, so bulk-copy ordinary UTF-16 runs without ever
    // splitting a surrogate pair: neither half compares equal to an ASCII
    // delimiter, meaning both halves always stay inside the same run.
    let i = 0
    while (i < text.length) {
      if (!this.skipLf && this.state === 'quoted' && text[i] !== '"') {
        let end = i + 1
        while (end < text.length && text[end] !== '"') end += 1
        this.sink.fieldText(text.slice(i, end))
        i = end
        continue
      }
      if (
        !this.skipLf &&
        this.state === 'unquoted' &&
        text[i] !== ',' &&
        text[i] !== '\n' &&
        text[i] !== '\r' &&
        text[i] !== '"'
      ) {
        let end = i + 1
        while (
          end < text.length &&
          text[end] !== ',' &&
          text[end] !== '\n' &&
          text[end] !== '\r' &&
          text[end] !== '"'
        ) {
          end += 1
        }
        this.sink.fieldText(text.slice(i, end))
        i = end
        continue
      }
      consume(text.charAt(i))
      i += 1
    }
  }

  finish(): void {
    if (this.state === 'quoted') {
      this.parseError('unterminated quoted field')
    }
    if (this.state === 'closing-quote') {
      // A closing quote at EOF is complete without a following separator.
      this.endField()
      this.endRow('\n')
      this.state = 'start'
      return
    }
    if (this.state === 'unquoted') {
      this.endField()
      this.endRow('\n')
      this.state = 'start'
      return
    }
    if (this.inRecord) {
      // EOF after a comma completes the final empty field.
      this.startField()
      this.endField()
      this.endRow('\n')
    }
  }
}

const asciiFold = (value: string): string => value.replace(/[A-Z]/g, (ch) => ch.toLowerCase())

class CsvSqlSerializer implements CsvEventSink {
  readonly out: string[] = []
  rows = 0
  columns: readonly string[] = []

  private recordNumber = 1
  private headerFields: string[] | null = []
  private headerField = ''
  private insertPrefix = ''
  private fieldIndex = 0
  private fieldMode: 'none' | 'text' | 'deciding-null' = 'none'
  private pendingNull = ''

  constructor(
    private readonly table: string,
    private readonly nullValue: string | undefined
  ) {}

  startField(): void {
    if (this.headerFields !== null) {
      if (this.headerFields.length >= D1_CSV_MAX_COLUMNS) {
        throw invalid(
          'OF_D1_CSV_HEADER',
          `CSV header exceeds the ${D1_CSV_MAX_COLUMNS}-column limit`
        )
      }
      this.headerField = ''
      return
    }

    this.fieldIndex += 1
    this.out.push(this.fieldIndex === 1 ? this.insertPrefix : ',')
    if (this.nullValue === undefined) {
      this.out.push("'")
      this.fieldMode = 'text'
    } else {
      this.pendingNull = ''
      this.fieldMode = 'deciding-null'
    }
  }

  fieldText(text: string): void {
    if (this.headerFields !== null) {
      this.headerField += text
      if (this.headerField.length > D1_CSV_MAX_IDENTIFIER_CHARS) {
        throw invalid(
          'OF_D1_CSV_HEADER',
          `CSV header column names are limited to ${D1_CSV_MAX_IDENTIFIER_CHARS} characters`
        )
      }
      return
    }

    if (this.fieldMode === 'text') {
      this.out.push(quoteText(text))
      return
    }
    if (this.fieldMode !== 'deciding-null' || this.nullValue === undefined) {
      throw invalid('OF_D1_CSV_PARSE', 'internal serializer state error')
    }

    // NULL recognition is exact-field equality. Compare whole Unicode code
    // points and buffer at most marker-length+1 characters; once the field
    // cannot equal the marker, the small prefix is emitted as text and the
    // remainder streams without buffering.
    let offset = 0
    while (offset < text.length) {
      if (this.fieldMode !== 'deciding-null') {
        this.out.push(quoteText(text.slice(offset)))
        break
      }
      const code = text.codePointAt(offset) ?? 0
      const ch = String.fromCodePoint(code)
      offset += code > 0xffff ? 2 : 1
      const next = this.pendingNull + ch
      if (this.nullValue.startsWith(next)) {
        this.pendingNull = next
        continue
      }
      this.out.push("'")
      this.out.push(quoteText(this.pendingNull))
      this.pendingNull = ''
      this.fieldMode = 'text'
      this.out.push(quoteText(ch))
    }
  }

  endField(): void {
    if (this.headerFields !== null) {
      this.headerFields.push(this.headerField)
      this.headerField = ''
      return
    }
    if (this.fieldMode === 'deciding-null' && this.nullValue !== undefined) {
      if (this.pendingNull === this.nullValue) {
        this.out.push('NULL')
      } else {
        this.out.push("'")
        this.out.push(quoteText(this.pendingNull))
        this.out.push("'")
      }
    } else if (this.fieldMode === 'text') {
      this.out.push("'")
    } else {
      throw invalid('OF_D1_CSV_PARSE', 'internal serializer state error')
    }
    this.fieldMode = 'none'
    this.pendingNull = ''
  }

  private validateHeader(fields: readonly string[]): void {
    if (fields.length === 0) {
      throw invalid('OF_D1_CSV_HEADER', 'CSV header has no columns')
    }
    const seen = new Set<string>()
    for (const [index, field] of fields.entries()) {
      if (!validD1CsvIdentifier(field)) {
        throw invalid(
          'OF_D1_CSV_HEADER',
          `CSV header column ${index + 1} is empty, over ${D1_CSV_MAX_IDENTIFIER_CHARS} characters, or contains NUL`
        )
      }
      // SQLite identifier lookup folds ASCII case. Two header spellings that
      // fold together would compile to ambiguous duplicate column references.
      const key = asciiFold(field)
      if (seen.has(key)) {
        throw invalid(
          'OF_D1_CSV_HEADER',
          `CSV header column '${field}' duplicates an earlier column name`
        )
      }
      seen.add(key)
    }
  }

  endRow(): void {
    if (this.headerFields !== null) {
      this.validateHeader(this.headerFields)
      this.columns = Object.freeze([...this.headerFields])
      const columnSql = this.headerFields.map(quoteIdentifier).join(',')
      this.insertPrefix = `INSERT INTO ${quoteIdentifier(this.table)} (${columnSql}) VALUES(`
      this.headerFields = null
      this.headerField = ''
    } else {
      if (this.fieldIndex !== this.columns.length) {
        throw invalid(
          'OF_D1_CSV_ROW_ARITY',
          `CSV record ${this.recordNumber} has ${this.fieldIndex} field(s); the header has ${this.columns.length}`
        )
      }
      this.rows += 1
      this.out.push(');\n')
    }
    this.fieldIndex = 0
    this.recordNumber += 1
  }
}

export interface D1CsvConversionStats {
  rows: number
  columns: readonly string[]
  inputBytes: number
  inputSha256: string
}

export interface D1CsvSqlConversion {
  stream: Readable
  stats(): D1CsvConversionStats
}

/** Convert a UTF-8 CSV byte stream into a streaming SQL INSERT script.
 * `inputMaxBytes` is enforced while reading; the caller's artifact store is
 * responsible for enforcing the generated-SQL byte cap while writing. */
export function createD1CsvSqlStream(
  source: AsyncIterable<Uint8Array>,
  options: { table: string; nullValue?: string; inputMaxBytes: number }
): D1CsvSqlConversion {
  if (!validD1CsvIdentifier(options.table)) {
    throw invalid(
      'OF_D1_CSV_TABLE',
      `target table names must be 1-${D1_CSV_MAX_IDENTIFIER_CHARS} characters and contain no NUL`
    )
  }
  if (options.nullValue !== undefined && options.nullValue.length > D1_CSV_MAX_NULL_MARKER_CHARS) {
    throw invalid(
      'OF_D1_CSV_NULL_MARKER',
      `NULL markers are limited to ${D1_CSV_MAX_NULL_MARKER_CHARS} characters`
    )
  }

  const serializer = new CsvSqlSerializer(options.table, options.nullValue)
  const parser = new StreamingCsvParser(serializer)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const encoder = new TextEncoder()
  const inputHash = createHash('sha256')
  let inputBytes = 0
  let inputSha256 = ''
  let bomCheckPending = true

  const invalidUtf8 = () =>
    invalid('OF_D1_CSV_INVALID_UTF8', 'CSV input must be valid UTF-8 (a UTF-8 BOM is allowed)')

  const drain = (): Uint8Array | null => {
    if (serializer.out.length === 0) return null
    const text = serializer.out.join('')
    serializer.out.length = 0
    return encoder.encode(text)
  }

  const generate = async function* (): AsyncGenerator<Uint8Array> {
    for await (const chunk of source) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      inputBytes += bytes.byteLength
      if (inputBytes > options.inputMaxBytes) {
        throw new D1CsvImportError(
          413,
          'OF_D1_CSV_TOO_LARGE',
          `CSV input exceeds the ${options.inputMaxBytes}-byte transfer cap`
        )
      }
      inputHash.update(bytes)
      let text: string
      try {
        text = decoder.decode(bytes, { stream: true })
      } catch {
        throw invalidUtf8()
      }
      if (bomCheckPending && text.length > 0) {
        if (text.startsWith('\ufeff')) text = text.slice(1)
        bomCheckPending = false
      }
      if (text.length === 0) continue
      parser.push(text)
      const out = drain()
      if (out) yield out
    }
    try {
      // Flush the streaming decoder: truncated multibyte input at EOF is an
      // encoding error, not a partially imported final character.
      decoder.decode()
    } catch {
      throw invalidUtf8()
    }
    parser.finish()
    const out = drain()
    if (out) yield out
    if (serializer.rows === 0) {
      throw invalid(
        'OF_D1_CSV_NO_ROWS',
        serializer.columns.length === 0
          ? 'CSV input is empty or missing its required header row'
          : 'CSV input contains a header but no data rows'
      )
    }
    inputSha256 = inputHash.digest('hex')
  }

  return {
    stream: Readable.from(generate()),
    stats: () => ({
      rows: serializer.rows,
      columns: serializer.columns,
      inputBytes,
      inputSha256,
    }),
  }
}
