/** Resolve declared fixture identities without changing the binding's API shape. */
export function bindingRecipe(template, identities) {
  return Object.fromEntries(
    Object.entries(template).map(([key, value]) => {
      if (typeof value !== 'string' || !value.startsWith('$')) return [key, value]
      const slot = value.slice(1)
      if (!Object.hasOwn(identities, slot))
        throw new Error(`missing binding fixture identity ${slot}`)
      return [key, identities[slot]]
    })
  )
}
