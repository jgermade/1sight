/** Opens a dialog over everything. It also closes with a click out of it, and `onClosed` is called when it has gone. */
export function openDialog(dialog: HTMLDialogElement | null | undefined, onClosed: () => void): void {
  if (!dialog) return
  const isOut = ({ target, clientX, clientY }: MouseEvent): boolean => {
    const { left, right, top, bottom } = dialog.getBoundingClientRect()
    return target === dialog && (clientX < left || clientX > right || clientY < top || clientY > bottom)
  }
  // Selecting a text can end out of it.
  let isFromOut = false
  dialog.addEventListener('pointerdown', (event) => { isFromOut = isOut(event) })
  dialog.addEventListener('click', (event) => { if (isFromOut && isOut(event)) dialog.close() })
  dialog.addEventListener('close', async (event) => {
    if (event.target !== dialog) return
    await Promise.allSettled(dialog.getAnimations({ subtree: true }).map(({ finished }) => finished))
    onClosed()
  })
  dialog.showModal()
}

/**
 * Opens a dialog inside the one where it is, under its header, so that there are never two windows. It covers only what is under that header, whose
 * button closes both. Escape, or a click on what is covered, closes this one alone.
 */
export function openSheet(sheet: HTMLDialogElement, parent: HTMLDialogElement, onClosed: () => void): void {
  const place = [...parent.children].find((child) => child.contains(sheet))
  // Not the header. With `showModal()` that would be out of reach too.
  const covered = [...parent.children].filter((child): child is HTMLElement => child instanceof HTMLElement && child !== place && child.tagName !== 'HEADER' && !child.inert)
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return
    // Before it gets to the parent.
    event.preventDefault()
    event.stopPropagation()
    sheet.close()
  }
  const close = (): void => sheet.close()
  for (const element of covered) element.inert = true
  window.addEventListener('keydown', onKey, true)
  parent.addEventListener('close', close)
  sheet.addEventListener('close', async (event) => {
    if (event.target !== sheet) return
    for (const element of covered) element.inert = false
    window.removeEventListener('keydown', onKey, true)
    parent.removeEventListener('close', close)
    await Promise.allSettled(sheet.getAnimations({ subtree: true }).map(({ finished }) => finished))
    onClosed()
  }, { once: true })
  sheet.show()
}

/** Closes the one that is open, as its button does. */
export function closeDialog(): void {
  document.querySelector<HTMLDialogElement>('dialog[open]')?.close()
}
