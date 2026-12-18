import { nextTick } from 'vue'

/** Move focus to the first control a form marked invalid after the validation
 *  errors have rendered. The scope is normally the form element; document is
 *  only the fallback for legacy call sites. */
export async function focusFirstInvalidControl(scope?: ParentNode | null): Promise<void> {
  await nextTick()
  ;(scope ?? document).querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
}

/** Focus one control after its error has rendered. */
export async function focusControlById(id: string): Promise<void> {
  await nextTick()
  document.getElementById(id)?.focus()
}

/** True for the client-error statuses the plane uses for validation and
 *  conflicts that belong back on a form field. */
export function isFieldValidationStatus(status: number | undefined): boolean {
  return status === 400 || status === 409 || status === 422
}

/** Pick the form field named by a plane validation message. Aliases are
 *  lower-case substrings; put specific names before generic ones. */
export function serverErrorField<T extends string>(
  message: string,
  aliases: readonly (readonly [T, readonly string[]])[]
): T | null {
  const normalized = message.toLowerCase()
  for (const [field, names] of aliases) {
    if (names.some((name) => normalized.includes(name))) return field
  }
  return null
}
