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

/** Closes the one that is open, as its button does. */
export function closeDialog(): void {
  document.querySelector<HTMLDialogElement>('dialog[open]')?.close()
}
