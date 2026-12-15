<script lang="ts">
import { cloneVNode, defineComponent, h, type VNode } from 'vue'

const CONTROL_TAGS = new Set(['input', 'select', 'textarea'])

function forwardInvalid(vnode: VNode, invalid: boolean, errorId?: string): VNode {
  if (typeof vnode.type === 'string' && CONTROL_TAGS.has(vnode.type)) {
    if (!invalid) return vnode
    return cloneVNode(vnode, {
      'aria-invalid': 'true',
      ...(errorId ? { 'aria-describedby': errorId } : {}),
    })
  }
  if (Array.isArray(vnode.children)) {
    const cloned = cloneVNode(vnode)
    cloned.children = vnode.children.map((child) =>
      typeof child === 'object' && child !== null
        ? forwardInvalid(child as VNode, invalid, errorId)
        : child
    )
    return cloned
  }
  return vnode
}

export default defineComponent({
  props: {
    focused: { type: Boolean, default: false },
    invalid: { type: Boolean, default: false },
    errorId: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    return () =>
      h(
        'div',
        { class: ['inp', { on: props.focused, bad: props.invalid }] },
        slots.default?.().map((vnode) => forwardInvalid(vnode, props.invalid, props.errorId))
      )
  },
})
</script>
