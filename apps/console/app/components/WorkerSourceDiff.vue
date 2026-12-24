<script setup lang="ts">
import { diffSourceLines, type SourceDiffLine } from '~/utils/sourceDiff'
import { useI18n } from '~/composables/useI18n'

export interface SourceDiffFile {
  name: string
  before: string
  after: string
}

const props = defineProps<{ changes: SourceDiffFile[] }>()
const { t } = useI18n()
const rows = computed(() =>
  props.changes.map((change) => ({
    name: change.name,
    lines: diffSourceLines(change.before, change.after),
  }))
)
function prefix(line: SourceDiffLine) {
  if (line.kind === 'add') return '+'
  if (line.kind === 'remove') return '−'
  if (line.kind === 'gap') return '…'
  return ' '
}
</script>

<template>
  <div class="src-diff">
    <section v-for="file in rows" :key="file.name" class="src-diff-file">
      <div class="src-diff-name mono">{{ file.name }}</div>
      <div
        class="src-diff-lines mono"
        role="group"
        :aria-label="t('worker.files.diffAria', { name: file.name })"
      >
        <div
          v-for="(line, index) in file.lines"
          :key="index"
          class="src-diff-line"
          :class="`is-${line.kind}`"
        >
          <span class="src-diff-mark" aria-hidden="true">{{ prefix(line) }}</span><span
            class="src-diff-text"
            >{{ line.text }}</span
          >
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.src-diff {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.src-diff-file {
  border: 1px solid var(--b1);
  border-radius: 8px;
  overflow: hidden;
  background: var(--s2);
}
.src-diff-name {
  padding: 8px 12px;
  border-bottom: 1px solid var(--b1);
  font-size: 12.5px;
  color: var(--t1);
  overflow-wrap: anywhere;
}
.src-diff-lines {
  max-height: 300px;
  overflow: auto;
  padding: 8px 0;
  font-size: 12px;
  line-height: 1.55;
}
.src-diff-line {
  display: flex;
  gap: 6px;
  padding: 0 12px;
  white-space: pre;
}
.src-diff-mark {
  flex: none;
  width: 10px;
  user-select: none;
  color: var(--t3);
}
.src-diff-line.is-add {
  background: color-mix(in srgb, var(--ok, #059669) 12%, transparent);
  color: var(--t1);
}
.src-diff-line.is-add .src-diff-mark {
  color: var(--ok, #059669);
}
.src-diff-line.is-remove {
  background: color-mix(in srgb, var(--err, #dc2626) 12%, transparent);
  color: var(--t1);
}
.src-diff-line.is-remove .src-diff-mark {
  color: var(--err, #dc2626);
}
.src-diff-line.is-context {
  color: var(--t3);
}
.src-diff-line.is-gap {
  color: var(--t4, var(--t3));
}
.src-diff-text {
  min-width: 0;
}
</style>
