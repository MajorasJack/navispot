"use client"

import { useCallback, useEffect, type KeyboardEvent, type RefObject } from "react"

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",")

const focusableWithin = (container: HTMLElement): HTMLElement[] =>
  [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((element) => !element.closest("[inert]"))

/**
 * Makes an element behave as a modal dialog for the keyboard.
 *
 * While mounted, every other child of `document.body` is made inert, so neither the pointer nor assistive
 * technology reaches the page behind; the root must therefore be a direct child of `document.body` (render it
 * through a portal). Focus moves to `initialFocusRef` on mount and goes back to whatever had it before once the
 * dialog unmounts. The returned key handler, put on the root, keeps Tab and Shift+Tab cycling inside it.
 */
export const useModalFocus = (
  rootRef: RefObject<HTMLElement | null>,
  initialFocusRef: RefObject<HTMLElement | null>,
): ((event: KeyboardEvent<HTMLElement>) => void) => {
  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const root = rootRef.current
    const madeInert = [...document.body.children].filter(
      (element): element is HTMLElement => element instanceof HTMLElement && element !== root && !element.hasAttribute("inert"),
    )
    madeInert.forEach((element) => element.setAttribute("inert", ""))
    initialFocusRef.current?.focus()

    return () => {
      madeInert.forEach((element) => element.removeAttribute("inert"))
      if (previouslyFocused?.isConnected) previouslyFocused.focus()
    }
  }, [rootRef, initialFocusRef])

  return useCallback(
    (event: KeyboardEvent<HTMLElement>): void => {
      const root = rootRef.current
      if (event.key !== "Tab" || root === null) return
      const focusable = focusableWithin(root)
      if (focusable.length === 0) {
        event.preventDefault()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      const isOutside = !(active instanceof HTMLElement) || !focusable.includes(active)
      if (event.shiftKey && (active === first || isOutside)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || isOutside)) {
        event.preventDefault()
        first.focus()
      }
    },
    [rootRef],
  )
}
