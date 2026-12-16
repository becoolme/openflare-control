/**
 * Minimal, deliberately closed markdown renderer for advisory remediation
 * text. It escapes the whole input first and then only introduces a fixed set
 * of tags, so a feed author cannot inject script, event handlers or unsafe
 * link schemes through an advisory.
 */
const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ESCAPES[character] ?? character)
}

function inlineMarkdown(escaped: string): string {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, (_match, label: string, url: string) => {
      const safe = url.replace(/&quot;/g, '"').replace(/"/g, '%22')
      return `<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`
    })
}

/** Render the small markdown subset advisories use. Never returns raw input. */
export function renderAdvisoryMarkdown(value: string | null | undefined): string {
  if (!value) return ''
  const escaped = escapeHtml(String(value))
  return inlineMarkdown(escaped)
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim()
      if (trimmed.startsWith('- ')) return `<span class="md-li">• ${trimmed.slice(2)}</span>`
      return line
    })
    .join('<br>')
}
