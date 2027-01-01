import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from '@vitest/browser/context'
import { cleanup, render } from 'vitest-browser-react'

vi.mock('next/link', () => {
  const Link = ({ href, children, ...props }) => (
    <a href={typeof href === 'string' ? href : '#'} {...props}>{children}</a>
  )
  return { __esModule: true, default: Link }
})

import Header from '@/components/header/Header.jsx'
import SaveModal from '@/components/modals/SaveModal.jsx'
import '@/app/globals.css'
import useKeyboardShortcuts from '@/hooks/useKeyboardShortcuts.js'
import useAuthStore from '@/store/useAuthStore.js'
import useCollabStore from '@/store/useCollabStore.js'
import useSketchStore, { TOOLS } from '@/store/useSketchStore.js'
import useUIStore from '@/store/useUIStore.js'

function flushAnimationFrames() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  })
}

function resetStores() {
  useSketchStore.setState({
    activeTool: TOOLS.SELECT,
    viewMode: false,
    zenMode: false,
    toolLock: false,
    rulersEnabled: false,
    currentShape: null,
  })
  useUIStore.setState({
    saveModalOpen: false,
    saveModalTab: 'save',
    aiModalOpen: false,
    commandPaletteOpen: false,
    exportImageModalOpen: false,
    findBarOpen: false,
    canvasPropertiesOpen: false,
    imageGenerateModalOpen: false,
    menuOpen: false,
    resolvedTheme: 'dark',
    workspaceName: 'cosmic-penguin',
    templateSlug: null,
    sessionEncryptionKey: null,
  })
  useCollabStore.setState({
    activeRoomId: null,
    roomId: null,
    inviteToken: null,
    connected: false,
    sharingEnabled: false,
    isAdmin: false,
    error: null,
    ws: null,
  })
  useAuthStore.setState({ isAuthenticated: false, user: null })
}

function TestHarness({ openerDisabled = false, openerInert = false, withPersistentOpener = true }) {
  useKeyboardShortcuts()
  const toggleSaveModal = useUIStore((s) => s.toggleSaveModal)

  return (
    <main>
      <button type="button" id="before-modal">Before</button>
      {withPersistentOpener && (
        <div inert={openerInert || undefined}>
          <button
            type="button"
            data-testid="share-opener"
            disabled={openerDisabled}
            onClick={toggleSaveModal}
          >
            Share
          </button>
        </div>
      )}
      <svg id="freehand-canvas" tabIndex={-1} />
      <SaveModal />
      <button type="button" id="after-modal">After</button>
    </main>
  )
}

describe('SaveModal accessibility and keyboard interactions', () => {
  const originalBodyClassName = document.body.className

  beforeEach(() => {
    resetStores()
    vi.spyOn(window, 'fetch').mockResolvedValue(
      new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
  })

  afterEach(() => {
    document.body.className = originalBodyClassName
    cleanup()
    resetStores()
    vi.restoreAllMocks()
    delete window.__sceneSerializer
    delete window.__canvasCommands
  })

  it('exposes dialog semantics, moves initial focus inside, traps Tab/Shift+Tab, and closes on Escape restoring opener focus', async () => {
    await render(<TestHarness />)
    await flushAnimationFrames()

    const opener = document.querySelector('[data-testid="share-opener"]')
    opener.focus()
    await userEvent.click(page.getByTestId('share-opener'))
    await flushAnimationFrames()

    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog).toBeTruthy()
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    const headingId = dialog.getAttribute('aria-labelledby')
    expect(headingId).toBeTruthy()
    expect(document.getElementById(headingId)?.textContent).toBe('Workspace actions')

    const closeBtn = dialog.querySelector('button[aria-label="Close"]')
    expect(closeBtn).toBeTruthy()
    expect(document.activeElement).toBe(closeBtn)

    // Tab backwards from the first focusable control wraps to the last focusable inside dialog.
    await userEvent.tab({ shift: true })
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(closeBtn)
    expect(document.activeElement.textContent).toContain('Save workspace now')

    // Tab forwards from the last focusable control wraps back to Close button (never escapes to Before/After).
    await userEvent.tab()
    expect(document.activeElement).toBe(closeBtn)

    // Escape closes via useKeyboardShortcuts and restores focus to the opener button.
    await userEvent.keyboard('{Escape}')
    await flushAnimationFrames()

    expect(useUIStore.getState().saveModalOpen).toBe(false)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('falls back to #freehand-canvas when opener unmounts or becomes inert/hidden before close', async () => {
    // 1. Unmounted opener (like CommandPalette)
    const { rerender } = await render(<TestHarness withPersistentOpener />)
    await flushAnimationFrames()

    const opener = document.querySelector('[data-testid="share-opener"]')
    opener.focus()
    await userEvent.click(page.getByTestId('share-opener'))
    await flushAnimationFrames()

    // Unmount opener while modal stays open.
    await rerender(<TestHarness withPersistentOpener={false} />)
    await flushAnimationFrames()

    await userEvent.keyboard('{Escape}')
    await flushAnimationFrames()
    expect(useUIStore.getState().saveModalOpen).toBe(false)
    expect(document.activeElement).toBe(document.getElementById('freehand-canvas'))

    // 2. Inert container opener (like AppMenu closing with inert={!menuOpen})
    await rerender(<TestHarness withPersistentOpener openerInert={false} />)
    await flushAnimationFrames()

    const activeOpener = document.querySelector('[data-testid="share-opener"]')
    activeOpener.focus()
    await userEvent.click(page.getByTestId('share-opener'))
    await flushAnimationFrames()

    await rerender(<TestHarness withPersistentOpener openerInert />)
    await flushAnimationFrames()

    await userEvent.keyboard('{Escape}')
    await flushAnimationFrames()
    expect(useUIStore.getState().saveModalOpen).toBe(false)
    expect(document.activeElement).toBe(document.getElementById('freehand-canvas'))
  })

  it('supports WAI-ARIA tablist navigation (ArrowLeft/Right, Home/End) and one Share tabpanel', async () => {
    await render(<TestHarness />)
    await flushAnimationFrames()

    useUIStore.getState().openSaveModal('save')
    await flushAnimationFrames()

    const tablist = document.querySelector('[role="tablist"]')
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'))
    expect(tabs).toHaveLength(4)
    expect(tabs.map((t) => t.textContent.trim())).toEqual(['Save', 'Export', 'Share', 'Publish'])

    tabs[0].focus()
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
    expect(tabs[0].getAttribute('tabindex')).toBe('0')
    expect(tabs[1].getAttribute('tabindex')).toBe('-1')

    await userEvent.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(tabs[1])
    expect(tabs[1].getAttribute('aria-selected')).toBe('true')
    expect(document.querySelectorAll('[role="tabpanel"]')).toHaveLength(1)
    expect(document.getElementById(tabs[1].getAttribute('aria-controls'))?.getAttribute('aria-labelledby')).toBe(tabs[1].id)

    await userEvent.keyboard('{End}')
    expect(document.activeElement).toBe(tabs[3])
    expect(tabs[3].getAttribute('aria-selected')).toBe('true')

    await userEvent.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(tabs[0])
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')

    await userEvent.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(tabs[3])
    expect(tabs[3].getAttribute('aria-selected')).toBe('true')

    await userEvent.keyboard('{Home}')
    expect(document.activeElement).toBe(tabs[0])
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')

    // Share tab has exactly one tabpanel containing both Live Collaborate and View-only share cards.
    await userEvent.click(page.getByRole('tab', { name: 'Share' }))
    await flushAnimationFrames()
    const sharePanels = document.querySelectorAll('[role="tabpanel"]')
    expect(sharePanels).toHaveLength(1)
    expect(sharePanels[0].textContent).toContain('Live Collaborate')
    expect(sharePanels[0].textContent).toContain('View-only share')
  })

  it('exposes group labels and aria-pressed state for Background and Scale toggles', async () => {
    await render(<TestHarness />)
    useUIStore.getState().openSaveModal('export')
    await flushAnimationFrames()

    const bgGroup = page.getByRole('group', { name: 'Export background' })
    const scaleGroup = page.getByRole('group', { name: 'Scale' })
    await expect.element(bgGroup).toBeVisible()
    await expect.element(scaleGroup).toBeVisible()

    const darkBtn = page.getByRole('button', { name: 'Dark' })
    const lightBtn = page.getByRole('button', { name: 'Light' })
    const noneBtn = page.getByRole('button', { name: 'None' })
    await expect.element(darkBtn).toHaveAttribute('aria-pressed', 'true')
    await expect.element(lightBtn).toHaveAttribute('aria-pressed', 'false')
    await expect.element(noneBtn).toHaveAttribute('aria-pressed', 'false')

    await userEvent.click(lightBtn)
    await expect.element(darkBtn).toHaveAttribute('aria-pressed', 'false')
    await expect.element(lightBtn).toHaveAttribute('aria-pressed', 'true')

    await userEvent.click(noneBtn)
    await expect.element(lightBtn).toHaveAttribute('aria-pressed', 'false')
    await expect.element(noneBtn).toHaveAttribute('aria-pressed', 'true')

    const btn1x = page.getByRole('button', { name: '1x' })
    const btn4x = page.getByRole('button', { name: '4x' })
    const btn8x = page.getByRole('button', { name: '8x' })
    await expect.element(btn4x).toHaveAttribute('aria-pressed', 'true')
    await expect.element(btn1x).toHaveAttribute('aria-pressed', 'false')

    await userEvent.click(btn8x)
    await expect.element(btn4x).toHaveAttribute('aria-pressed', 'false')
    await expect.element(btn8x).toHaveAttribute('aria-pressed', 'true')

    const dialogButtons = Array.from(document.querySelectorAll('[role="dialog"] button'))
    expect(dialogButtons.length).toBeGreaterThan(0)
    for (const btn of dialogButtons) {
      expect(btn.getAttribute('type')).toBe('button')
    }
  })

  it('provides accessible names for Workspace Name, Collaboration link, View-only link, Published URL, and Publish fields', async () => {
    await render(<TestHarness />)
    useUIStore.setState({ sessionEncryptionKey: 'test-enc-key' })
    useUIStore.getState().openSaveModal('save')
    await flushAnimationFrames()

    // Save tab -> Workspace Name
    const workspaceInput = page.getByRole('textbox', { name: 'Workspace Name' })
    await expect.element(workspaceInput).toBeVisible()
    await expect.element(workspaceInput).toHaveValue('cosmic-penguin')

    // Share tab -> Collaboration link + View-only share link
    useCollabStore.setState({ roomId: 'room-123', inviteToken: 'inv-456', connected: true })
    window.__sceneSerializer = {
      save: () => ({ format: 'lixsketch', shapes: [] }),
    }
    vi.spyOn(window, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ token: 'share-tok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    await userEvent.click(page.getByRole('tab', { name: 'Share' }))
    await flushAnimationFrames()

    const collabInput = page.getByRole('textbox', { name: 'Collaboration link' })
    await expect.element(collabInput).toBeVisible()

    await userEvent.click(page.getByRole('button', { name: /Create view-only link/i }))
    const shareLinkInput = page.getByRole('textbox', { name: 'View-only share link' })
    await expect.element(shareLinkInput).toBeVisible()

    // Publish tab -> form fields, then Published template URL
    await userEvent.click(page.getByRole('tab', { name: 'Publish' }))
    await flushAnimationFrames()

    await expect.element(page.getByRole('textbox', { name: 'Public title' })).toBeVisible()
    await expect.element(page.getByRole('textbox', { name: 'Public description' })).toBeVisible()
    await expect.element(page.getByRole('textbox', { name: 'Tags' })).toBeVisible()

    useUIStore.setState({ templateSlug: 'demo-template' })
    await flushAnimationFrames()
    await expect.element(page.getByRole('textbox', { name: 'Published template URL' })).toBeVisible()
  })

  it('shows a high-contrast visible focus indicator on the Header Share button after Escape in light and dark themes, without showing it on mouse close', async () => {
    function HeaderHarness() {
      useKeyboardShortcuts()
      return (
        <div>
          <Header />
          <SaveModal />
        </div>
      )
    }

    await render(<HeaderHarness />)
    await flushAnimationFrames()

    const shareButton = page.getByRole('button', { name: 'Share', exact: true })
    const getShareElement = () => Array.from(document.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Share',
    )

    for (const [themeClass, expectedAccentRgb] of [
      ['canvas-mode theme-light ui-light', 'rgb(105, 101, 219)'],
      ['canvas-mode theme-dark ui-dark', 'rgb(168, 165, 255)'],
    ]) {
      document.body.className = themeClass

      // 1. Mouse click Share -> Escape restores focus with visible contrasting ring
      await userEvent.click(shareButton)
      await flushAnimationFrames()
      await userEvent.keyboard('{Escape}')
      await flushAnimationFrames()
      await new Promise((resolve) => setTimeout(resolve, 260))

      const shareEl = getShareElement()
      expect(shareEl).toBeTruthy()
      expect(document.activeElement).toBe(shareEl)
      expect(shareEl.matches(':focus-visible')).toBe(true)
      const escapeStyle = getComputedStyle(shareEl)
      expect(escapeStyle.boxShadow).not.toBe('none')
      expect(escapeStyle.boxShadow).toContain(`${expectedAccentRgb} 0px 0px 0px 4px`)

      // 2. Keyboard Tab onto Share also activates visible focus indicator
      await userEvent.tab({ shift: true })
      await userEvent.tab()
      await new Promise((resolve) => setTimeout(resolve, 260))
      expect(document.activeElement).toBe(shareEl)
      expect(shareEl.matches(':focus-visible')).toBe(true)
      expect(getComputedStyle(shareEl).boxShadow).not.toBe('none')

      // 3. Plain mouse click on Share -> mouse click Close keeps keyboard focus ring off
      await userEvent.click(page.getByRole('button', { name: 'Open command center (Ctrl + /)' }))
      await flushAnimationFrames()
      useUIStore.setState({ commandPaletteOpen: false })
      await userEvent.click(shareButton)
      await flushAnimationFrames()
      await userEvent.click(page.getByRole('button', { name: 'Close' }))
      await flushAnimationFrames()
      await new Promise((resolve) => setTimeout(resolve, 260))
      expect(document.activeElement).toBe(shareEl)
      expect(shareEl.matches(':focus-visible')).toBe(false)
      expect(getComputedStyle(shareEl).boxShadow).toBe('none')
    }
  })
})
