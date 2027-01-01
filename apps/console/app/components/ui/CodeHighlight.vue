<script setup lang="ts">
/**
 * Read-only syntax-highlighted code block. Tokenizes in memory and renders
 * every token as an interpolated text node — never as raw HTML — so untrusted
 * page output cannot inject markup. Colors come from the console's existing
 * `--syn-*` theme variables, which are tuned for both dark and light themes.
 */
import { computed } from 'vue'
import { highlightCode, type CodeLang, type HighlightTokenType } from '~/utils/codeHighlight'

const props = defineProps<{ code: string; lang?: CodeLang }>()

const tokens = computed(() => highlightCode(props.code, props.lang ?? 'text'))

const classFor: Record<HighlightTokenType, string | null> = {
  text: null,
  tag: 'chl-tag',
  attr: 'chl-attr',
  string: 'chl-string',
  comment: 'chl-comment',
  doctype: 'chl-comment',
  punct: 'chl-punct',
  key: 'chl-key',
  number: 'chl-number',
  literal: 'chl-literal',
}
</script>

<template>
  <pre class="codehl mono"><code><span
    v-for="(token, index) in tokens"
    :key="index"
    :class="classFor[token.type]"
  >{{ token.text }}</span></code></pre>
</template>

<style scoped>
.codehl {
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
  margin: 0;
  background: var(--s1);
  padding: 12px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--t2);
}
.chl-tag {
  color: var(--syn-k);
}
.chl-attr {
  color: var(--syn-v);
}
.chl-string {
  color: var(--syn-s);
}
.chl-comment {
  color: var(--syn-c);
  font-style: italic;
}
.chl-punct {
  color: var(--t3);
}
.chl-key {
  color: var(--syn-v);
}
.chl-number {
  color: var(--syn-p);
}
.chl-literal {
  color: var(--syn-k);
}
</style>
