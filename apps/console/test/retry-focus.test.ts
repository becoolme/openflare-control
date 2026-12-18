import { afterEach, describe, expect, it } from 'vitest'
import { retryKeepingFocus } from '~/utils/retryFocus'

function setup(html: string) {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.appendChild(root)
  return root
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('retryKeepingFocus', () => {
  it('moves focus to the next control when the banner goes away', async () => {
    const root = setup(
      '<section id="c"><div data-x-error><button id="retry">Retry</button></div></section>'
    )
    root.querySelector<HTMLElement>('#retry')!.focus()
    await retryKeepingFocus('data-x-error', () => {
      root.querySelector('#c')!.innerHTML = '<select id="next"></select>'
    })
    expect(document.activeElement?.id).toBe('next')
  })

  it('returns focus to the new Retry button when the error comes back', async () => {
    const root = setup(
      '<section id="c"><div data-x-error><button id="retry">Retry</button></div></section>'
    )
    root.querySelector<HTMLElement>('#retry')!.focus()
    await retryKeepingFocus('data-x-error', async () => {
      root.querySelector('#c')!.innerHTML =
        '<a href="#x">elsewhere</a><div data-x-error><button id="retry2">Retry</button></div>'
    })
    expect(document.activeElement?.id).toBe('retry2')
  })

  it('focuses the container when nothing inside it is focusable', async () => {
    const root = setup(
      '<div id="c"><span data-x-error><button id="retry">Retry</button></span></div>'
    )
    root.querySelector<HTMLElement>('#retry')!.focus()
    await retryKeepingFocus('data-x-error', () => {
      root.querySelector('#c')!.innerHTML = '<span>3 databases</span>'
    })
    expect(document.activeElement?.id).toBe('c')
    expect(root.querySelector('#c')!.getAttribute('tabindex')).toBe('-1')
  })

  it('leaves focus alone when the user already moved it', async () => {
    const root = setup(
      '<input id="other" /><section id="c"><div data-x-error><button id="retry">Retry</button></div></section>'
    )
    root.querySelector<HTMLElement>('#retry')!.focus()
    await retryKeepingFocus('data-x-error', () => {
      root.querySelector('#c')!.innerHTML = '<select id="next"></select>'
      root.querySelector<HTMLElement>('#other')!.focus()
    })
    expect(document.activeElement?.id).toBe('other')
  })

  it('runs the refresh without moving focus when focus was not in the banner', async () => {
    let ran = false
    setup('<section><div data-x-error><button>Retry</button></div></section>')
    await retryKeepingFocus('data-x-error', () => {
      ran = true
    })
    expect(ran).toBe(true)
    expect(document.activeElement).toBe(document.body)
  })
})
