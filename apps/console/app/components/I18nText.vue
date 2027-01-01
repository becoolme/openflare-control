<script lang="ts">
import { Fragment, cloneVNode, defineComponent, h, useSlots, type PropType, type VNode } from 'vue'
import { useI18n } from '~/composables/useI18n'

export default defineComponent({
  name: 'I18nText',
  props: {
    keypath: { type: String, required: true },
    params: {
      type: Object as PropType<Record<string, string | number>>,
      default: undefined,
    },
  },
  setup(props) {
    const slots = useSlots()
    const { t } = useI18n()
    return () => {
      const children: Array<string | VNode> = []
      for (const [index, part] of t(props.keypath)
        .split(/(\{\w+\})/g)
        .entries()) {
        const name = /^\{(\w+)\}$/.exec(part)?.[1]
        if (!name) {
          if (part) children.push(part)
          continue
        }
        const slot = slots[name]
        if (slot) {
          for (const [childIndex, vnode] of slot().entries())
            children.push(cloneVNode(vnode, { key: `${name}-${index}-${childIndex}` }))
        } else {
          children.push(String(props.params?.[name] ?? part))
        }
      }
      return h(Fragment, null, children)
    }
  },
})
</script>
