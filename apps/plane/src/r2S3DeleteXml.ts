import { S3Error } from './r2S3Error.js'

const MALFORMED_DELETE_XML =
  'The XML you provided was not well-formed or did not validate against our published schema.'

function xmlCodePoint(value: number): string {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff
    ? String.fromCodePoint(value)
    : '\uFFFD'
}

function xmlUnescape(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => xmlCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => xmlCodePoint(Number(dec)))
    .replaceAll('&amp;', '&')
}

export function parseDeleteObjectsXml(xml: string): { keys: string[]; quiet: boolean } {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
    throw new S3Error(400, 'MalformedXML', MALFORMED_DELETE_XML)
  }
  const document = xml.replace(/<!--[\s\S]*?-->/g, '')
  const root = /<Delete(?:\s[^>]*)?>([\s\S]*?)<\/Delete>/.exec(document)
  if (!root) throw new S3Error(400, 'MalformedXML', MALFORMED_DELETE_XML)
  const before = document
    .slice(0, root.index)
    .replace(/^\uFEFF/, '')
    .replace(/<\?xml\s[^?]*\?>/i, '')
  const after = document.slice(root.index + root[0].length)
  if (before.trim() !== '' || after.trim() !== '') {
    throw new S3Error(400, 'MalformedXML', MALFORMED_DELETE_XML)
  }
  const body = root[1] ?? ''
  const keys: string[] = []
  for (const match of body.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
    const key = xmlUnescape(match[1] ?? '')
    if (!key || Buffer.byteLength(key, 'utf8') > 1024) {
      throw new S3Error(400, 'InvalidArgument', 'One or more object keys are invalid')
    }
    keys.push(key)
  }
  if (keys.length === 0) {
    throw new S3Error(400, 'MalformedXML', 'The Delete request did not include any Key elements.')
  }
  if (keys.length > 1000) {
    throw new S3Error(400, 'MalformedXML', 'A Delete request may contain at most 1000 keys.')
  }
  const withoutKeys = body.replace(/<Key>[\s\S]*?<\/Key>/g, '')
  return { keys, quiet: /<Quiet>\s*true\s*<\/Quiet>/i.test(withoutKeys) }
}
