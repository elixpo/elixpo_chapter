import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from '@vitest/browser/context'
import { cleanup, render } from 'vitest-browser-react'

import AppWebEmbedModal from '@/components/modals/WebEmbedModal.jsx'
import AppToolbar from '@/components/toolbar/Toolbar.jsx'
import useAppKeyboardShortcuts from '@/hooks/useKeyboardShortcuts.js'
import useAppSketchStore, { TOOLS as APP_TOOLS } from '@/store/useSketchStore.js'
import useAppUIStore from '@/store/useUIStore.js'

import PackageWebEmbedModal from '../../src/react/components/modals/WebEmbedModal.jsx'
import PackageToolbar from '../../src/react/components/Toolbar.jsx'
import { installEngineShortcuts } from '../../src/EngineShortcuts.js'
import usePkgSketchStore, { TOOLS as PKG_TOOLS } from '../../src/react/store/useSketchStore.js'
import usePkgUIStore from '../../src/react/store/useUIStore.js'

function flushAnimationFrames() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  })
}

const implementations = [
  {
    name: 'app',
    Modal: AppWebEmbedModal,
    sketchStore: useAppSketchStore,
    uiStore: useAppUIStore,
    tools: APP_TOOLS,
    useShortcuts: useAppKeyboardShortcuts,
  },
  {
    name: 'package',
    Modal: PackageWebEmbedModal,
    sketchStore: usePkgSketchStore,
    uiStore: usePkgUIStore,
    tools: PKG_TOOLS,
    installShortcuts: (setTool, getTool) => installEngineShortcuts(
      { setActiveTool: setTool },
      { getActiveTool: getTool },
    ),
  },
]

function resetStores() {
  useAppSketchStore.setState({
    activeTool: APP_TOOLS.SELECT,
    viewMode: false,
    toolLock: false,
  })
  useAppUIStore.setState({
    saveModalOpen: false,
    aiModalOpen: false,
    commandPaletteOpen: false,
    exportImageModalOpen: false,
    findBarOpen: false,
    canvasPropertiesOpen: false,
    imageGenerateModalOpen: false,
    menuOpen: false,
  })
  usePkgSketchStore.setState({
    activeTool: PKG_TOOLS.SELECT,
    viewMode: false,
    toolLock: false,
  })
  usePkgUIStore.setState({
    saveModalOpen: false,
    aiModalOpen: false,
    graphModalOpen: false,
    commandPaletteOpen: false,
    exportImageModalOpen: false,
    findBarOpen: false,
    canvasPropertiesOpen: false,
    imageGenerateModalOpen: false,
    menuOpen: false,
  })
}

for (const impl of implementations) {
  const { name, Modal, sketchStore, tools } = impl

  function Harness({ withEphemeralOpener = false }) {
    if (impl.useShortcuts) impl.useShortcuts()
    const [showEphemeral, setShowEphemeral] = useState(true)

    const triggerEmbedSignal = () => {
      sketchStore.getState().setActiveTool(tools.WEB_EMBED)
      // Mirror SketchEngine.setActiveTool('web-embed') calling both open signals.
      window.__showWebEmbedModal?.()
      window.dispatchEvent(new CustomEvent('lixsketch:open-web-embed'))
    }

    return (
      <main>
        <button type="button" id="outside-before">Before</button>
        <button
          type="button"
          data-testid="persistent-opener"
          onClick={triggerEmbedSignal}
        >
          Open web embed
        </button>
        {withEphemeralOpener && showEphemeral && (
          <button
            type="button"
            data-testid="ephemeral-opener"
            onClick={() => {
              setShowEphemeral(false)
              triggerEmbedSignal()
            }}
          >
            Ephemeral open
          </button>
        )}
        <svg id="freehand-canvas" tabIndex={-1} />
        <Modal />
        <button type="button" id="outside-after">After</button>
      </main>
    )
  }

  describe(`${name} WebEmbedModal accessibility and focus lifecycle`, () => {
    let uninstallShortcuts = null

    beforeEach(() => {
      resetStores()
      window.__placeWebEmbed = vi.fn()
      if (impl.installShortcuts) {
        uninstallShortcuts = impl.installShortcuts(
          (tool) => sketchStore.getState().setActiveTool(tool),
          () => sketchStore.getState().activeTool,
        )
      }
    })

    afterEach(() => {
      uninstallShortcuts?.()
      uninstallShortcuts = null
      cleanup()
      resetStores()
      delete window.__placeWebEmbed
    })

    it('exposes dialog semantics, heading label, accessible close button with hidden icon, and labelled URL input', async () => {
      await render(<Harness />)
      const opener = page.getByTestId('persistent-opener')
      await opener.click()
      await flushAnimationFrames()

      const dialog = page.getByRole('dialog', { name: 'Embed a website' })
      await expect.element(dialog).toBeVisible()
      await expect.element(dialog).toHaveAttribute('aria-modal', 'true')

      const dialogEl = document.querySelector('[role="dialog"]')
      const headingId = dialogEl.getAttribute('aria-labelledby')
      expect(headingId).toBeTruthy()
      expect(document.getElementById(headingId)?.textContent).toBe('Embed a website')

      const closeBtn = page.getByRole('button', { name: 'Close' })
      await expect.element(closeBtn).toBeVisible()
      const closeIcon = closeBtn.element().querySelector('i')
      expect(closeIcon?.getAttribute('aria-hidden')).toBe('true')

      const urlInput = page.getByLabelText('HTTPS URL')
      await expect.element(urlInput).toBeVisible()
      await expect.element(urlInput).toHaveFocus()
    })

    it('traps Tab and Shift+Tab within the modal without escaping to background controls', async () => {
      await render(<Harness />)
      await page.getByTestId('persistent-opener').click()
      await flushAnimationFrames()

      const urlInput = document.getElementById('web-embed-url')
      const closeBtn = document.querySelector('[role="dialog"] button[aria-label="Close"]')
      const submitBtn = document.querySelector('[role="dialog"] button[type="submit"]')
      const outsideBefore = document.getElementById('outside-before')
      const outsideAfter = document.getElementById('outside-after')

      // DOM order inside form: Close button (first), URL input, Submit button (last).
      expect(document.activeElement).toBe(urlInput)

      await userEvent.tab()
      expect(document.activeElement).toBe(submitBtn)

      // Tab from last wraps back to first (Close button), never reaching outside controls.
      await userEvent.tab()
      expect(document.activeElement).toBe(closeBtn)
      expect(document.activeElement).not.toBe(outsideBefore)
      expect(document.activeElement).not.toBe(outsideAfter)

      // Shift+Tab from first wraps back to last (Submit button).
      await userEvent.tab({ shift: true })
      expect(document.activeElement).toBe(submitBtn)

      // Shift+Tab again moves back to URL input.
      await userEvent.tab({ shift: true })
      expect(document.activeElement).toBe(urlInput)
    })

    it('closes on Escape and Close button, restoring focus to the opener and blocking background canvas shortcuts while open', async () => {
      await render(<Harness />)
      const opener = document.getElementById('persistent-opener') || document.querySelector('[data-testid="persistent-opener"]')
      opener.focus()
      await userEvent.click(page.getByTestId('persistent-opener'))
      await flushAnimationFrames()

      // Move focus onto the non-input Submit button and press a canvas shortcut ('r').
      const submitBtn = document.querySelector('[role="dialog"] button[type="submit"]')
      submitBtn.focus()
      await userEvent.keyboard('r')
      expect(sketchStore.getState().activeTool).toBe(tools.WEB_EMBED)

      // Escape closes the modal and restores focus to the opener.
      await userEvent.keyboard('{Escape}')
      await flushAnimationFrames()
      await expect.element(page.getByRole('dialog', { name: 'Embed a website' })).not.toBeInTheDocument()
      expect(document.activeElement).toBe(opener)
      expect(sketchStore.getState().activeTool).toBe(tools.SELECT)

      // Reopen via keyboard Enter and dismiss via Close button -> restores focus to opener.
      await userEvent.keyboard('{Enter}')
      await flushAnimationFrames()
      await expect.element(page.getByRole('dialog', { name: 'Embed a website' })).toBeVisible()
      await userEvent.click(page.getByRole('button', { name: 'Close' }))
      await flushAnimationFrames()
      await expect.element(page.getByRole('dialog', { name: 'Embed a website' })).not.toBeInTheDocument()
      expect(document.activeElement).toBe(opener)
    })

    it('falls back to #freehand-canvas when the opener unmounts before dismissal', async () => {
      await render(<Harness withEphemeralOpener />)
      await userEvent.click(page.getByTestId('ephemeral-opener'))
      await flushAnimationFrames()

      await expect.element(page.getByRole('dialog', { name: 'Embed a website' })).toBeVisible()
      await userEvent.keyboard('{Escape}')
      await flushAnimationFrames()

      expect(document.activeElement).toBe(document.getElementById('freehand-canvas'))
    })

    it('announces unsupported URL errors with role="alert", links aria-invalid and aria-describedby, and clears on edit', async () => {
      await render(<Harness />)
      await userEvent.click(page.getByTestId('persistent-opener'))
      await flushAnimationFrames()

      const urlInput = page.getByLabelText('HTTPS URL')
      await userEvent.type(urlInput, 'https://unsupported.example.com/page')
      await userEvent.click(page.getByRole('button', { name: 'Place on canvas' }))
      await flushAnimationFrames()

      const alert = page.getByRole('alert')
      await expect.element(alert).toBeVisible()
      await expect.element(alert).toHaveTextContent('This site is not currently supported for web embeds.')
      expect(alert.element().textContent).not.toContain('Request whitelist')

      const alertId = alert.element().getAttribute('id')
      expect(alertId).toBeTruthy()
      await expect.element(urlInput).toHaveAttribute('aria-invalid', 'true')
      await expect.element(urlInput).toHaveAttribute('aria-describedby', alertId)

      // Editing clears stale error and invalid state.
      await userEvent.type(urlInput, 's')
      await flushAnimationFrames()
      await expect.element(page.getByRole('alert')).not.toBeInTheDocument()
      await expect.element(urlInput).not.toHaveAttribute('aria-invalid')
      await expect.element(urlInput).not.toHaveAttribute('aria-describedby')
    })

    it('places valid allowlisted URLs on submit, closes the dialog, and restores focus', async () => {
      await render(<Harness />)
      const opener = document.querySelector('[data-testid="persistent-opener"]')
      await userEvent.click(page.getByTestId('persistent-opener'))
      await flushAnimationFrames()

      const urlInput = page.getByLabelText('HTTPS URL')
      await userEvent.type(urlInput, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
      await userEvent.click(page.getByRole('button', { name: 'Place on canvas' }))
      await flushAnimationFrames()

      expect(window.__placeWebEmbed).toHaveBeenCalledWith('https://www.youtube.com/embed/dQw4w9WgXcQ')
      await expect.element(page.getByRole('dialog', { name: 'Embed a website' })).not.toBeInTheDocument()
      expect(document.activeElement).toBe(opener)
    })

    if (name === 'app') {
      it('closes on backdrop pointerdown and restores focus to the opener', async () => {
        await render(<Harness />)
        const opener = document.querySelector('[data-testid="persistent-opener"]')
        await userEvent.click(page.getByTestId('persistent-opener'))
        await flushAnimationFrames()

        const overlay = document.querySelector('[role="dialog"]').parentElement
        overlay.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
        await flushAnimationFrames()

        await expect.element(page.getByRole('dialog', { name: 'Embed a website' })).not.toBeInTheDocument()
        expect(document.activeElement).toBe(opener)
      })
    }
  })
}

describe('Toolbar More tools -> Web embed focus race regression', () => {
  beforeEach(() => {
    resetStores()
    window.__placeWebEmbed = vi.fn()
  })

  afterEach(() => {
    cleanup()
    resetStores()
    delete window.__placeWebEmbed
  })

  it('app Toolbar More tools leaves initial focus in the Web Embed URL input without stealing it back to More tools, and restores focus to More tools on Escape', async () => {
    function ToolbarIntegrationHarness() {
      useAppKeyboardShortcuts()
      return (
        <main>
          <AppToolbar />
          <svg id="freehand-canvas" tabIndex={-1} />
          <AppWebEmbedModal />
        </main>
      )
    }

    const unsubscribe = useAppSketchStore.subscribe((state, prev) => {
      if (state.activeTool === APP_TOOLS.WEB_EMBED && prev?.activeTool !== APP_TOOLS.WEB_EMBED) {
        window.__showWebEmbedModal?.()
        window.dispatchEvent(new CustomEvent('lixsketch:open-web-embed'))
      }
    })

    try {
      await render(<ToolbarIntegrationHarness />)
      const moreBtn = page.getByRole('button', { name: 'More tools' })
      await userEvent.click(moreBtn)
      await flushAnimationFrames()

      const webEmbedMenuItem = page.getByRole('menuitem', { name: /Web embed/i })
      await userEvent.click(webEmbedMenuItem)
      // Wait multiple animation frames so any deferred Toolbar rAF would have fired.
      await flushAnimationFrames()
      await flushAnimationFrames()

      await expect.element(page.getByRole('dialog', { name: 'Embed a website' })).toBeVisible()
      await expect.element(page.getByLabelText('HTTPS URL')).toHaveFocus()

      await userEvent.keyboard('{Escape}')
      await flushAnimationFrames()
      await expect.element(page.getByRole('dialog', { name: 'Embed a website' })).not.toBeInTheDocument()
      await expect.element(moreBtn).toHaveFocus()

      // Non-WebEmbed tool in More tools still restores focus to the More tools button.
      await userEvent.click(moreBtn)
      await flushAnimationFrames()
      await userEvent.click(page.getByRole('menuitem', { name: /Frame/i }))
      await flushAnimationFrames()
      expect(useAppSketchStore.getState().activeTool).toBe(APP_TOOLS.FRAME)
      await expect.element(moreBtn).toHaveFocus()

      // Keyboard shortcut 'w' opens WebEmbedModal with focus in the URL input.
      await userEvent.keyboard('w')
      await flushAnimationFrames()
      await expect.element(page.getByRole('dialog', { name: 'Embed a website' })).toBeVisible()
      await expect.element(page.getByLabelText('HTTPS URL')).toHaveFocus()
    } finally {
      unsubscribe()
    }
  })

  it('package Toolbar More tools opens WebEmbedModal with focus on the URL input', async () => {
    function PackageToolbarHarness() {
      return (
        <main>
          <PackageToolbar />
          <svg id="freehand-canvas" tabIndex={-1} />
          <PackageWebEmbedModal />
        </main>
      )
    }

    const unsubscribe = usePkgSketchStore.subscribe((state, prev) => {
      if (state.activeTool === PKG_TOOLS.WEB_EMBED && prev?.activeTool !== PKG_TOOLS.WEB_EMBED) {
        window.__showWebEmbedModal?.()
        window.dispatchEvent(new CustomEvent('lixsketch:open-web-embed'))
      }
    })

    try {
      await render(<PackageToolbarHarness />)
      await userEvent.click(page.getByRole('button', { name: 'More tools' }))
      await flushAnimationFrames()
      await userEvent.click(page.getByRole('button', { name: /Web embed/i }))
      await flushAnimationFrames()

      await expect.element(page.getByRole('dialog', { name: 'Embed a website' })).toBeVisible()
      await expect.element(page.getByLabelText('HTTPS URL')).toHaveFocus()
    } finally {
      unsubscribe()
    }
  })
})
