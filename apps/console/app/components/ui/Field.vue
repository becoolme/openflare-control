<script lang="ts">
/**
 * UiField — one labelled form control: caption, control, hint and error.
 *
 *   <UiField :label="hostLabel" :hint="hostHint">
 *     <input v-model="host" />
 *   </UiField>
 *
 * The first form control (native input/select/textarea or a component) in the
 * default slot is the control. UiField gives it an
 * id (unless it has one), points the caption's `for` at it and links the hint
 * and error through `aria-describedby`, so callers write no ids by hand. For a
 * control that is not the first element, use the slot props instead:
 * `v-slot="{ id, describedBy, invalid }"`.
 *
 * `layout="stack"` (default) puts the caption above the control, for dialogs
 * and inline forms inside a UiFormGrid. `layout="row"` is the settings-list
 * row: caption and hint on the left, the control in a fixed column on the
 * right; consecutive rows are divided by a rule. `span` makes a stacked field
 * take a whole UiFormGrid row. `hide-label` keeps the caption for screen
 * readers only, for compact inline forms whose placeholder says the rest.
 */
import { cloneVNode, defineComponent, h, useId, type PropType, type VNode } from 'vue'

const CONTROL_TAGS = new Set(['input', 'select', 'textarea', 'button'])

/**
 * The control to label: the first native form control or component, looking
 * through fragments (v-if/v-for) and plain wrapper elements such as a div that
 * adds a unit suffix.
 */
function firstControl(nodes: VNode[] | undefined): VNode | undefined {
  for (const node of nodes ?? []) {
    if (node == null || typeof node !== 'object') continue
    if (typeof node.type === 'string' ? CONTROL_TAGS.has(node.type) : typeof node.type !== 'symbol')
      return node
    if (Array.isArray(node.children)) {
      const nested = firstControl(node.children as VNode[])
      if (nested) return nested
    }
  }
  return undefined
}

export default defineComponent({
  name: 'UiField',
  props: {
    label: { type: String, default: '' },
    hint: { type: String, default: '' },
    error: { type: String as PropType<string | null>, default: '' },
    layout: { type: String as PropType<'stack' | 'row'>, default: 'stack' },
    /** Take a whole row of the surrounding UiFormGrid. */
    span: { type: Boolean, default: false },
    /** Show the required marker. The control keeps its own `required`. */
    required: { type: Boolean, default: false },
    /** Control id to use when the control is not the first slot element. */
    for: { type: String, default: '' },
    /** Keep the caption for screen readers only (compact inline forms). */
    hideLabel: { type: Boolean, default: false },
  },
  setup(props, { slots }) {
    const autoId = `field-${useId()}`
    return () => {
      const hasHint = !!props.hint || !!slots.hint
      const ids = (id: string) => ({
        id,
        hintId: `${id}-hint`,
        errorId: `${id}-error`,
        describedBy:
          [props.error ? `${id}-error` : '', hasHint ? `${id}-hint` : '']
            .filter(Boolean)
            .join(' ') || undefined,
      })
      let wired: ReturnType<typeof ids>
      let content: VNode[] | undefined
      if (props.for) {
        // An explicit id: the caller wires its control through the slot props.
        wired = ids(props.for)
        content = slots.default?.({ ...wired, invalid: !!props.error })
      } else {
        const nodes = slots.default?.({ ...ids(autoId), invalid: !!props.error })
        const control = firstControl(nodes)
        wired = ids((control?.props?.id as string | undefined) || autoId)
        content = nodes?.map((node) =>
          control && (node === control || containsNode(node, control))
            ? wire(node, control, wired.id, wired.describedBy, !!props.error)
            : node
        )
      }
      const { id, hintId, errorId } = wired

      const caption =
        props.label || slots.label
          ? h('label', { class: ['ui-field-label', { 'sr-only': props.hideLabel }], for: id }, [
              slots.label ? slots.label() : props.label,
              props.required
                ? h('span', { class: 'ui-field-req', 'aria-hidden': 'true' }, '*')
                : null,
            ])
          : null
      const hint = hasHint
        ? h('p', { id: hintId, class: 'ui-field-hint' }, slots.hint ? slots.hint() : props.hint)
        : null
      const error = props.error
        ? h('p', { id: errorId, class: 'ui-field-error', role: 'alert' }, props.error)
        : null
      const classes = [
        'ui-field',
        `ui-field--${props.layout}`,
        { 'ui-field--span': props.span, 'ui-field--bad': !!props.error },
      ]
      if (props.layout === 'row')
        return h('div', { class: classes }, [
          h('div', { class: 'ui-field-text' }, [caption, hint]),
          h('div', { class: 'ui-field-control' }, [content, error]),
        ])
      return h('div', { class: classes }, [caption, content, hint, error])
    }
  },
})

function containsNode(root: VNode, target: VNode | undefined): boolean {
  if (!target || !Array.isArray(root.children)) return false
  return (root.children as VNode[]).some(
    (child) =>
      child === target || (typeof child === 'object' && child && containsNode(child, target))
  )
}

/** Clone `root`, adding the ids to `target` wherever it sits inside it. */
function wire(
  root: VNode,
  target: VNode,
  id: string,
  describedBy: string | undefined,
  invalid: boolean
): VNode {
  if (root === target) {
    const extra: Record<string, unknown> = { id }
    const own = target.props?.['aria-describedby'] as string | undefined
    const joined = [own, describedBy].filter(Boolean).join(' ')
    if (joined) extra['aria-describedby'] = joined
    if (invalid) extra['aria-invalid'] = 'true'
    return cloneVNode(target, extra)
  }
  const cloned = cloneVNode(root)
  // The compiler's block tree still points at the original children; make the
  // renderer diff the replaced children in full instead.
  ;(cloned as VNode & { dynamicChildren: VNode[] | null }).dynamicChildren = null
  cloned.patchFlag = -2 // PatchFlags.BAIL
  cloned.children = (root.children as VNode[]).map((child) =>
    typeof child === 'object' && child && (child === target || containsNode(child, target))
      ? wire(child, target, id, describedBy, invalid)
      : child
  )
  return cloned
}
</script>
