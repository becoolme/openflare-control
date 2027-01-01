<script setup lang="ts">
/** CodeMirror 6 wrapper: javascript highlighting, one-dark theme, console
 * typography. v-model is the document text. */
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
} from '@codemirror/view'
import { Compartment, EditorState } from '@codemirror/state'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { javascript } from '@codemirror/lang-javascript'
import { oneDark } from '@codemirror/theme-one-dark'
import { syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language'

const props = defineProps<{ modelValue: string; readonly?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const host = ref<HTMLElement | null>(null)
let view: EditorView | null = null
/* Compartments let a post-mount `readonly` change reconfigure the two
 * facets without remounting the editor. */
const readOnlyCompartment = new Compartment()
const editableCompartment = new Compartment()

onMounted(() => {
  if (!host.value) return
  view = new EditorView({
    parent: host.value,
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        javascript(),
        readOnlyCompartment.of(EditorState.readOnly.of(props.readonly === true)),
        editableCompartment.of(EditorView.editable.of(props.readonly !== true)),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        oneDark,
        EditorView.updateListener.of((u) => {
          if (u.docChanged) emit('update:modelValue', u.state.doc.toString())
        }),
        EditorView.theme({
          '&': { fontSize: '12.5px', backgroundColor: 'transparent' },
          '.cm-scroller': { fontFamily: "'Geist Mono', monospace", lineHeight: '1.6' },
          '.cm-gutters': { backgroundColor: 'transparent', border: 'none' },
          '&.cm-focused': { outline: 'none' },
        }),
      ],
    }),
  })
})

watch(
  () => props.readonly,
  (readonly) => {
    if (!view) return
    view.dispatch({
      effects: [
        readOnlyCompartment.reconfigure(EditorState.readOnly.of(readonly === true)),
        editableCompartment.reconfigure(EditorView.editable.of(readonly !== true)),
      ],
    })
  }
)

/* external replacement (file switch) — preserve when the change originated
 * inside the editor itself. */
watch(
  () => props.modelValue,
  (v) => {
    if (view && v !== view.state.doc.toString()) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: v } })
    }
  }
)

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})
</script>

<template>
  <div ref="host" class="code-editor-host" />
</template>

<style scoped>
.code-editor-host {
  flex: 1;
  min-height: 380px;
  overflow: hidden;
}

.code-editor-host :deep(.cm-scroller) {
  max-height: min(720px, calc(100vh - 240px));
  overflow: auto;
}
</style>
