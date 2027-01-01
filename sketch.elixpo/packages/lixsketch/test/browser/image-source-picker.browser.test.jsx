import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from '@vitest/browser/context'
import { cleanup, render } from 'vitest-browser-react'

import AppImageSourcePicker from '@/components/canvas/ImageSourcePicker.jsx'
import AppToolbar from '@/components/toolbar/Toolbar.jsx'
import AppCommandPalette from '@/components/modals/CommandPalette.jsx'
import AppImageGenerateModal from '@/components/modals/ImageGenerateModal.jsx'
import useAppKeyboardShortcuts from '@/hooks/useKeyboardShortcuts.js'
import useAppAuthStore from '@/store/useAuthStore.js'
import useAppSketchStore, { TOOLS as APP_TOOLS } from '@/store/useSketchStore.js'
import useAppUIStore from '@/store/useUIStore.js'

import PackageLixSketchCanvas from '../../src/react/LixSketchCanvas.jsx'
import PackageImageSourcePicker from '../../src/react/components/canvas/ImageSourcePicker.jsx'
import PackageToolbar from '../../src/react/components/Toolbar.jsx'
import PackageCommandPalette from '../../src/react/components/modals/CommandPalette.jsx'
import { installEngineShortcuts } from '../../src/EngineShortcuts.js'
import usePkgSketchStore, { TOOLS as PKG_TOOLS } from '../../src/react/store/useSketchStore.js'
import usePkgUIStore from '../../src/react/store/useUIStore.js'

const PICKER_LISTENER_DELAY_MS = 140

function flushAnimationFrames() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  })
}

async function waitForPickerReady() {
  await flushAnimationFrames()
  await new Promise((resolve) => setTimeout(resolve, PICKER_LISTENER_DELAY_MS))
  await flushAnimationFrames()
}

function resetStores() {
  useAppSketchStore.setState({
    activeTool: APP_TOOLS.SELECT,
    activeSidebar: null,
    selectedShapeSidebar: null,
    viewMode: false,
    zenMode: false,
    toolLock: false,
    gridEnabled: false,
    rulersEnabled: false,
    currentShape: null,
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
    activeSidebar: null,
    selectedShapeSidebar: null,
    viewMode: false,
    zenMode: false,
    toolLock: false,
    gridEnabled: false,
    rulersEnabled: false,
    currentShape: null,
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

function AppBareHarness({ children }) {
  useAppKeyboardShortcuts()
  return (
    <main>
      <div
        data-testid="outside-area"
        style={{ position: 'fixed', right: '20px', top: '20px', width: '40px', height: '40px' }}
      />
      <AppToolbar />
      <AppImageSourcePicker />
      {children}
    </main>
  )
}

function AppHarness() {
  return (
    <AppBareHarness>
      <AppCommandPalette />
      <AppImageGenerateModal />
    </AppBareHarness>
  )
}

function PortalTestDialog() {
  return createPortal(
    <div
      data-testid="portal-generator-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="Portaled dialog"
      tabIndex={-1}
    >
      <button type="button">Portaled control</button>
    </div>,
    document.body,
  )
}

function PackagePortalGeneratorModal() {
  const isOpen = usePkgUIStore((s) => s.imageGenerateModalOpen)
  const closeModal = usePkgUIStore((s) => s.closeImageGenerateModal)
  const dialogRef = useRef(null)

  useEffect(() => {
    if (!isOpen) return
    const frame = requestAnimationFrame(() => dialogRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [isOpen])

  if (!isOpen) return null

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          closeModal()
        }
      }}
    >
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Host AI Image Generator"
        tabIndex={-1}
      >
        <h2>Host Image Generator</h2>
        <button type="button" onClick={closeModal}>Close host generator</button>
      </section>
    </div>,
    document.body,
  )
}

function PackageBareHarness({ children }) {
  useEffect(() => {
    const engineAdapter = {
      get activeTool() {
        return usePkgSketchStore.getState().activeTool
      },
      setActiveTool(tool) {
        usePkgSketchStore.getState().setActiveTool(tool)
      },
    }
    const uninstall = installEngineShortcuts(engineAdapter, {
      setActiveTool: (tool) => usePkgSketchStore.getState().setActiveTool(tool),
    })
    return () => {
      uninstall()
    }
  }, [])

  return (
    <main>
      <div
        data-testid="outside-area"
        style={{ position: 'fixed', right: '20px', top: '20px', width: '40px', height: '40px' }}
      />
      <PackageToolbar />
      <PackageImageSourcePicker />
      {children}
    </main>
  )
}

function PackageHarness() {
  return (
    <PackageBareHarness>
      <PackageCommandPalette />
      <PackagePortalGeneratorModal />
    </PackageBareHarness>
  )
}

const IMPLEMENTATIONS = [
  {
    name: 'app',
    Harness: AppHarness,
    BareHarness: AppBareHarness,
    sketchStore: useAppSketchStore,
    uiStore: useAppUIStore,
    TOOLS: APP_TOOLS,
    prevButtonTitle: 'Freehand (P or 7)',
    nextButtonTitle: 'Icon (I)',
    rectButtonTitle: 'Rectangle (R or 2)',
    hasGenerateModalUI: true,
  },
  {
    name: 'package',
    Harness: PackageHarness,
    BareHarness: PackageBareHarness,
    sketchStore: usePkgSketchStore,
    uiStore: usePkgUIStore,
    TOOLS: PKG_TOOLS,
    prevButtonTitle: 'Freehand (P)',
    nextButtonTitle: 'Icon (I)',
    rectButtonTitle: 'Rectangle (R)',
    hasGenerateModalUI: false,
  },
]

describe.each(IMPLEMENTATIONS)('$name ImageSourcePicker browser accessibility', (impl) => {
  let uploadSpy

  beforeEach(() => {
    resetStores()
    uploadSpy = vi.fn()
    window.openImageFilePicker = uploadSpy
  })

  afterEach(() => {
    cleanup()
    resetStores()
    delete window.openImageFilePicker
    delete window.__showImageSourcePicker
    delete window.__spacePanActive
    delete window.__canvasCommands
    document.getElementById('lixsketch-toast-host')?.remove()
  })

  async function mountHarness() {
    await render(<impl.Harness />)
    await flushAnimationFrames()
  }

  function getImageButton() {
    return document.querySelector('button[title="Image (9)"]')
  }

  function getMenu() {
    return document.getElementById('image-source-picker-menu')
  }

  function getMenuItems() {
    return Array.from(document.querySelectorAll('#image-source-picker-menu [role="menuitem"]'))
  }

  async function openViaButton() {
    await userEvent.click(page.getByTitle('Image (9)'))
    await waitForPickerReady()
  }

  async function openViaShortcut() {
    // Ensure focus is not in an input so shortcut 9 reaches the global key handler.
    document.body.focus()
    await userEvent.keyboard('9')
    await waitForPickerReady()
  }

  async function assertGlobalSpaceHandlerAttached() {
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    await userEvent.keyboard('{Space>}')
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.PAN)
    expect(window.__spacePanActive).toBe(true)
    await userEvent.keyboard('{/Space}')
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(window.__spacePanActive).toBe(false)
  }

  it('opens via toolbar button, updates ARIA state, and focuses Generate with AI', async () => {
    await mountHarness()
    const imageBtn = getImageButton()
    expect(imageBtn).toBeTruthy()
    expect(imageBtn.getAttribute('aria-haspopup')).toBe('menu')
    expect(imageBtn.getAttribute('aria-expanded')).toBe('false')
    expect(imageBtn.getAttribute('aria-controls')).toBeNull()

    await openViaButton()

    const menu = getMenu()
    const items = getMenuItems()
    expect(menu).toBeTruthy()
    expect(menu.getAttribute('role')).toBe('menu')
    expect(menu.getAttribute('aria-label')).toBe('Image source')
    expect(items).toHaveLength(2)
    expect(items[0].textContent).toContain('Generate with AI')
    expect(items[1].textContent).toContain('Upload from device')
    expect(imageBtn.getAttribute('aria-expanded')).toBe('true')
    expect(imageBtn.getAttribute('aria-controls')).toBe('image-source-picker-menu')
    expect(document.activeElement).toBe(items[0])
  })

  it('opens via keyboard shortcut 9 and moves initial focus to Generate with AI', async () => {
    await mountHarness()
    await openViaShortcut()

    const imageBtn = getImageButton()
    const items = getMenuItems()
    expect(getMenu()).toBeTruthy()
    expect(imageBtn.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(items[0])
  })

  it('navigates and wraps with ArrowDown and ArrowUp between real menu items', async () => {
    await mountHarness()
    await openViaButton()

    const items = getMenuItems()
    expect(document.activeElement).toBe(items[0])

    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(items[1])

    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(items[0])

    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(items[1])

    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(items[0])
  })

  it('closes on Escape, resets aria-expanded, and restores focus to the Image toolbar button', async () => {
    await mountHarness()
    await openViaShortcut()

    const imageBtn = getImageButton()
    expect(getMenu()).toBeTruthy()
    expect(imageBtn.getAttribute('aria-expanded')).toBe('true')

    await userEvent.keyboard('{Escape}')
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(imageBtn.getAttribute('aria-expanded')).toBe('false')
    expect(imageBtn.getAttribute('aria-controls')).toBeNull()
    expect(document.activeElement).toBe(imageBtn)
  })

  it('closes on Tab and moves browser focus to the hardcoded next toolbar button', async () => {
    await mountHarness()
    await openViaButton()

    const nextButton = document.querySelector(`button[title="${impl.nextButtonTitle}"]`)
    expect(nextButton).toBeTruthy()
    expect(document.activeElement).toBe(getMenuItems()[0])

    await userEvent.tab()
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(getImageButton().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(nextButton)
  })

  it('closes on Shift+Tab and moves browser focus to the hardcoded previous toolbar button', async () => {
    await mountHarness()
    await openViaButton()

    const prevButton = document.querySelector(`button[title="${impl.prevButtonTitle}"]`)
    expect(prevButton).toBeTruthy()
    expect(document.activeElement).toBe(getMenuItems()[0])

    await userEvent.tab({ shift: true })
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(getImageButton().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(prevButton)
  })

  it('activates Generate with AI via Enter and transitions the UI store', async () => {
    await mountHarness()
    await openViaButton()

    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(false)
    await userEvent.keyboard('{Enter}')
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(true)
    if (impl.hasGenerateModalUI) {
      expect(document.body.textContent).toContain('AI Image Generator')
    }
  })

  it('activates Generate with AI via Space without activating the global Pan tool', async () => {
    await mountHarness()
    await assertGlobalSpaceHandlerAttached()

    await openViaButton()
    expect(document.activeElement).toBe(getMenuItems()[0])

    await userEvent.keyboard(' ')
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(window.__spacePanActive).toBe(false)
    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(true)
    if (impl.hasGenerateModalUI) {
      expect(document.body.textContent).toContain('AI Image Generator')
    }
  })

  it('activates Upload from device via Enter and closes the picker', async () => {
    await mountHarness()
    await openViaButton()

    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(getMenuItems()[1])

    await userEvent.keyboard('{Enter}')
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(uploadSpy).toHaveBeenCalledTimes(1)
  })

  it('activates Upload from device via Space without activating the global Pan tool', async () => {
    await mountHarness()
    await assertGlobalSpaceHandlerAttached()

    await openViaButton()
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(getMenuItems()[1])

    await userEvent.keyboard(' ')
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(window.__spacePanActive).toBe(false)
    expect(uploadSpy).toHaveBeenCalledTimes(1)
  })

  it('lets modifier-key shortcuts pass through without picker interception', async () => {
    await mountHarness()
    await openViaButton()

    const menuEl = getMenu()
    const pickerPhaseDefaultPrevented = []
    const bubblePhaseDefaultPrevented = []

    const onMenuKeyDown = (e) => {
      pickerPhaseDefaultPrevented.push({ key: e.key, defaultPrevented: e.defaultPrevented })
    }
    const onDocumentBubble = (e) => {
      bubblePhaseDefaultPrevented.push({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
        defaultPrevented: e.defaultPrevented,
      })
    }

    menuEl.addEventListener('keydown', onMenuKeyDown)
    document.addEventListener('keydown', onDocumentBubble)

    try {
      await userEvent.keyboard('{Control>}u{/Control}')
      await userEvent.keyboard('{Control>}g{/Control}')
      await userEvent.keyboard('{Control>}{Shift>}g{/Shift}{/Control}')
      await userEvent.keyboard('{Meta>}u{/Meta}')
      await userEvent.keyboard('{Meta>}g{/Meta}')
      await userEvent.keyboard('{Alt>}u{/Alt}')
      await userEvent.keyboard('{Alt>}g{/Alt}')
    } finally {
      menuEl.removeEventListener('keydown', onMenuKeyDown)
      document.removeEventListener('keydown', onDocumentBubble)
    }

    // Picker remains open and neither picker option executed.
    expect(getMenu()).toBeTruthy()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.IMAGE)
    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(false)
    expect(uploadSpy).not.toHaveBeenCalled()

    // Capture listener in ImageSourcePicker must never preventDefault on any of these combos.
    expect(pickerPhaseDefaultPrevented.length).toBeGreaterThanOrEqual(7)
    for (const entry of pickerPhaseDefaultPrevented) {
      expect(entry.defaultPrevented).toBe(false)
    }

    // Ctrl+U, Meta+U, Alt+U, and Alt+G are not claimed by global canvas shortcuts either, so bubble ends unprevented.
    const uninterceptedBubbleEvents = bubblePhaseDefaultPrevented.filter(
      (entry) => entry.key.toLowerCase() === 'u' || (!entry.ctrlKey && !entry.metaKey && entry.key.toLowerCase() === 'g')
    )
    expect(uninterceptedBubbleEvents.length).toBeGreaterThanOrEqual(4)
    for (const entry of uninterceptedBubbleEvents) {
      expect(entry.defaultPrevented).toBe(false)
    }
  })

  it('triggers Generate with AI on plain G and Upload from device on plain U', async () => {
    await mountHarness()
    await openViaButton()

    await userEvent.keyboard('g')
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(true)

    resetStores()
    await openViaButton()

    await userEvent.keyboard('u')
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(uploadSpy).toHaveBeenCalledTimes(1)
  })

  it('toggles closed cleanly when clicking the Image toolbar button again and reopens on a third click', async () => {
    await mountHarness()
    await openViaButton()

    const imageBtn = getImageButton()
    expect(getMenu()).toBeTruthy()
    expect(imageBtn.getAttribute('aria-expanded')).toBe('true')

    await userEvent.click(page.getByTitle('Image (9)'))
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(imageBtn.getAttribute('aria-expanded')).toBe('false')
    expect(imageBtn.getAttribute('aria-controls')).toBeNull()
    expect(document.activeElement).toBe(imageBtn)

    await userEvent.click(page.getByTitle('Image (9)'))
    await waitForPickerReady()

    expect(getMenu()).toBeTruthy()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.IMAGE)
    expect(imageBtn.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(getMenuItems()[0])
  })

  it('does not let nested icon mousedown close the picker before the Image button toggles it', async () => {
    await mountHarness()
    await openViaButton()

    const imageBtn = getImageButton()
    const iconEl = imageBtn.querySelector('i.bx-image-alt')
    expect(iconEl).toBeTruthy()

    iconEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    expect(getMenu()).toBeTruthy()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.IMAGE)

    await userEvent.click(page.getByTitle('Image (9)'))
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(imageBtn.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(imageBtn)
  })

  it('closes when clicking outside after 100 ms and when switching to another toolbar tool', async () => {
    await mountHarness()
    await openViaButton()

    await userEvent.click(page.getByTestId('outside-area'))
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(getImageButton().getAttribute('aria-expanded')).toBe('false')

    await openViaButton()
    await userEvent.click(page.getByTitle(impl.rectButtonTitle))
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.RECTANGLE)
    expect(getImageButton().getAttribute('aria-expanded')).toBe('false')
  })

  it('triggers Generate with AI on immediate G before the 100 ms outside-click delay', async () => {
    await mountHarness()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      document.body.focus()
      await userEvent.keyboard('9')
      await flushAnimationFrames()

      expect(getMenu()).toBeTruthy()
      expect(document.activeElement).toBe(getMenuItems()[0])

      await userEvent.keyboard('g')
      await flushAnimationFrames()

      expect(getMenu()).toBeNull()
      expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
      expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('triggers Upload from device on immediate U before the 100 ms outside-click delay while preserving the outside-click delay', async () => {
    await mountHarness()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      document.body.focus()
      await userEvent.keyboard('9')
      await flushAnimationFrames()

      expect(getMenu()).toBeTruthy()
      expect(document.activeElement).toBe(getMenuItems()[0])

      // Outside mousedown before 100 ms must not close the picker (delay preserved).
      const outside = document.querySelector('[data-testid="outside-area"]')
      outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      expect(getMenu()).toBeTruthy()

      await userEvent.keyboard('u')
      await flushAnimationFrames()

      expect(getMenu()).toBeNull()
      expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
      expect(uploadSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores 9 and other background tool shortcuts while AI Image Generator is open', async () => {
    await mountHarness()
    await openViaButton()

    await userEvent.keyboard('{Enter}')
    await flushAnimationFrames()

    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(true)
    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)

    await userEvent.keyboard('9')
    await flushAnimationFrames()

    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(true)
    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)

    await userEvent.keyboard('r')
    await userEvent.keyboard(' ')
    await flushAnimationFrames()

    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(true)
    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(window.__spacePanActive).toBeFalsy()
  })

  it('closes AI Image Generator in one Escape press without leaking to a background picker or canvas deselection', async () => {
    const clearSelection = vi.fn()
    window.__canvasCommands = { clearSelection }

    await mountHarness()
    await openViaButton()

    await userEvent.keyboard('{Enter}')
    await flushAnimationFrames()

    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(true)
    expect(getMenu()).toBeNull()

    // Pressing 9 while the generator is open must not open a hidden picker behind it.
    await userEvent.keyboard('9')
    await flushAnimationFrames()
    expect(getMenu()).toBeNull()

    // A single Escape closes the generator directly instead of closing a background picker first.
    await userEvent.keyboard('{Escape}')
    await flushAnimationFrames()

    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(false)
    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
    expect(clearSelection).not.toHaveBeenCalled()
  })

  it('resumes 9 shortcut to reopen ImageSourcePicker after generator closes via Escape', async () => {
    await mountHarness()
    await openViaButton()

    await userEvent.keyboard('{Enter}')
    await flushAnimationFrames()
    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(true)

    await userEvent.keyboard('{Escape}')
    await flushAnimationFrames()
    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(false)
    expect(getMenu()).toBeNull()

    await userEvent.keyboard('9')
    await waitForPickerReady()

    expect(getMenu()).toBeTruthy()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.IMAGE)
    expect(document.activeElement).toBe(getMenuItems()[0])
  })

  it('ignores 9 for store-only modal state without dialog DOM and for a createPortal dialog in document.body', async () => {
    // 1. Store-only state: no dialog component mounted in the DOM at all.
    await render(<impl.BareHarness />)
    await flushAnimationFrames()

    impl.uiStore.setState({ imageGenerateModalOpen: true })
    await flushAnimationFrames()

    expect(
      document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'),
    ).toBeNull()

    document.body.focus()
    await userEvent.keyboard('9')
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)

    // 2. Real createPortal modal in document.body with imageGenerateModalOpen === false.
    cleanup()
    resetStores()
    await render(
      <impl.BareHarness>
        <PortalTestDialog />
      </impl.BareHarness>,
    )
    await flushAnimationFrames()

    const portalDialog = document.querySelector('[data-testid="portal-generator-dialog"]')
    expect(portalDialog).toBeTruthy()
    expect(portalDialog.parentElement).toBe(document.body)
    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(false)

    document.body.focus()
    await userEvent.keyboard('9')
    await flushAnimationFrames()

    expect(getMenu()).toBeNull()
    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.SELECT)
  })

  it('does not leave ImageSourcePicker active behind CommandPalette and does not treat FindBar as blocking', async () => {
    await mountHarness()
    await openViaButton()

    // Non-blocking FindBar must NOT suppress ImageSourcePicker.
    impl.uiStore.setState({ findBarOpen: true })
    await flushAnimationFrames()
    expect(getMenu()).toBeTruthy()
    impl.uiStore.setState({ findBarOpen: false })
    await flushAnimationFrames()

    // Open blocking CommandPalette (lacks aria-modal="true") over active ImageSourcePicker.
    impl.uiStore.setState({ commandPaletteOpen: true })
    await flushAnimationFrames()

    // Picker must not remain interactively mounted behind CommandPalette.
    expect(getMenu()).toBeNull()

    // Focus a tab button inside CommandPalette (not an <input>) and press G and Escape.
    const docTabBtn = Array.from(document.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Document',
    )
    expect(docTabBtn).toBeTruthy()
    docTabBtn.focus()

    await userEvent.keyboard('g')
    await flushAnimationFrames()
    expect(impl.uiStore.getState().imageGenerateModalOpen).toBe(false)

    await userEvent.keyboard('u')
    await flushAnimationFrames()
    expect(uploadSpy).not.toHaveBeenCalled()

    // Closing foreground modal via its own/global path should work cleanly without picker stealing Escape.
    if (impl.name === 'app') {
      await userEvent.keyboard('{Escape}')
    } else {
      impl.uiStore.setState({ commandPaletteOpen: false })
    }
    await flushAnimationFrames()
    expect(impl.uiStore.getState().commandPaletteOpen).toBe(false)

    // With commandPaletteOpen cleared while activeTool === IMAGE, normal picker G/U resume.
    if (impl.name === 'app') {
      impl.uiStore.setState({ commandPaletteOpen: false })
      await flushAnimationFrames()
    }
    expect(getMenu()).toBeTruthy()
    await userEvent.keyboard('u')
    await flushAnimationFrames()
    expect(uploadSpy).toHaveBeenCalledTimes(1)
  })

  it('sets Image toolbar aria-expanded="false" and omits aria-controls while CommandPalette hides the picker, then restores both', async () => {
    await mountHarness()
    await openViaButton()

    const imageBtn = getImageButton()
    expect(getMenu()).toBeTruthy()
    expect(imageBtn.getAttribute('aria-expanded')).toBe('true')
    expect(imageBtn.getAttribute('aria-controls')).toBe('image-source-picker-menu')

    // Open CommandPalette without changing activeTool away from IMAGE.
    impl.uiStore.setState({ commandPaletteOpen: true })
    await flushAnimationFrames()

    expect(impl.sketchStore.getState().activeTool).toBe(impl.TOOLS.IMAGE)
    expect(getMenu()).toBeNull()
    expect(imageBtn.getAttribute('aria-expanded')).toBe('false')
    expect(imageBtn.getAttribute('aria-controls')).toBeNull()

    // Close CommandPalette and verify picker + ARIA attributes restore.
    impl.uiStore.setState({ commandPaletteOpen: false })
    await flushAnimationFrames()

    expect(getMenu()).toBeTruthy()
    expect(imageBtn.getAttribute('aria-expanded')).toBe('true')
    expect(imageBtn.getAttribute('aria-controls')).toBe('image-source-picker-menu')
  })
})

describe('app ImageGenerateModal focus trapping, autofocus, Ctrl+Enter, and restoreFocus', () => {
  beforeEach(() => {
    resetStores()
    useAppAuthStore.setState({ isAuthenticated: false, user: null })
    window.openImageFilePicker = vi.fn()
  })

  afterEach(() => {
    cleanup()
    resetStores()
    useAppAuthStore.setState({ isAuthenticated: false, user: null })
    vi.restoreAllMocks()
    delete window.openImageFilePicker
    delete window.__showImageSourcePicker
    delete window.__spacePanActive
    delete window.__canvasCommands
  })

  it('traps Tab and Shift+Tab within ImageGenerateModal when initially focused on dialog container (!connectorReady)', async () => {
    await render(<AppHarness />)
    await flushAnimationFrames()

    await userEvent.click(page.getByTitle('Image (9)'))
    await waitForPickerReady()
    await userEvent.keyboard('{Enter}')
    await flushAnimationFrames()

    const dialog = document.querySelector('[role="dialog"][aria-modal="true"]')
    expect(dialog).toBeTruthy()
    expect(document.activeElement).toBe(dialog)

    const closeBtn = dialog.querySelector('button[aria-label="Close image generator"]')
    const signInBtn = Array.from(dialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Sign in',
    )
    expect(closeBtn).toBeTruthy()
    expect(signInBtn).toBeTruthy()

    // Tab from dialog container -> first focusable element inside dialog.
    await userEvent.tab()
    expect(document.activeElement).toBe(closeBtn)

    // Tab -> last focusable element inside dialog.
    await userEvent.tab()
    expect(document.activeElement).toBe(signInBtn)

    // Tab past last -> wraps to first inside dialog (never escapes to background toolbar).
    await userEvent.tab()
    expect(document.activeElement).toBe(closeBtn)

    // Shift+Tab before first -> wraps to last inside dialog.
    await userEvent.tab({ shift: true })
    expect(document.activeElement).toBe(signInBtn)

    await userEvent.keyboard('{Escape}')
    await flushAnimationFrames()
    expect(useAppUIStore.getState().imageGenerateModalOpen).toBe(false)
  })

  it('preserves textarea autofocus, Ctrl+Enter generation, Tab wrap, and opener focus restoration when connectorReady', async () => {
    const fetchSpy = vi.spyOn(window, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/api/integrations/pollinations')) {
        return new Response(
          JSON.stringify({ connected: true, usePersonalPollen: true, expired: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (String(url).includes('/api/ai/image')) {
        return new Response(
          JSON.stringify({ imageUrl: 'data:image/png;base64,AA==', width: 512, height: 512, model: 'flux' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })

    useAppAuthStore.setState({ isAuthenticated: true, user: { id: 'u1' } })

    await render(
      <>
        <AppHarness />
        <button
          type="button"
          data-testid="persistent-gen-opener"
          onClick={() => useAppUIStore.getState().toggleImageGenerateModal()}
        >
          Open AI Generator
        </button>
      </>,
    )
    await flushAnimationFrames()

    const opener = document.querySelector('[data-testid="persistent-gen-opener"]')
    opener.focus()
    await userEvent.click(page.getByTestId('persistent-gen-opener'))

    const promptTextarea = page.getByPlaceholder(/A calm hand-drawn/i)
    await expect.element(promptTextarea).toBeVisible()
    await flushAnimationFrames()

    const textareaEl = document.querySelector('textarea')
    expect(document.activeElement).toBe(textareaEl)

    // Ctrl+Enter submits generation once prompt is non-empty.
    await userEvent.fill(promptTextarea, 'A calm lavender diagram')
    await userEvent.keyboard('{Control>}{Enter}{/Control}')
    await vi.waitFor(() => {
      expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/api/ai/image'))).toBe(true)
    })

    const dialog = document.querySelector('[role="dialog"][aria-modal="true"]')
    const closeBtn = dialog.querySelector('button[aria-label="Close image generator"]')
    closeBtn.focus()
    expect(document.activeElement).toBe(closeBtn)

    // Shift+Tab from first control stays inside the modal (wraps to last enabled focusable control).
    await userEvent.tab({ shift: true })
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(closeBtn)

    // Tab back from last control wraps to first (Close button), never escaping to background toolbar.
    await userEvent.tab()
    expect(document.activeElement).toBe(closeBtn)

    // Single Escape closes modal and restores focus to the persistent opener button.
    await userEvent.keyboard('{Escape}')
    await flushAnimationFrames()
    expect(useAppUIStore.getState().imageGenerateModalOpen).toBe(false)
    expect(document.activeElement).toBe(opener)
  })
})

describe('Shift+R ruler toggle modal guard (app and package LixSketchCanvas)', () => {
  beforeEach(() => {
    resetStores()
    window.openImageFilePicker = vi.fn()
  })

  afterEach(() => {
    cleanup()
    resetStores()
    delete window.openImageFilePicker
    delete window.__showImageSourcePicker
    delete window.__spacePanActive
    delete window.__canvasCommands
    delete window.__sketchEngine
    delete window.__sketchStoreApi
    document.getElementById('lixsketch-toast-host')?.remove()
  })

  it('app: ignores Shift+R while AI Image Generator is open and resumes toggling rulers after Escape', async () => {
    await render(<AppHarness />)
    await flushAnimationFrames()

    await userEvent.click(page.getByTitle('Image (9)'))
    await waitForPickerReady()
    await userEvent.keyboard('{Enter}')
    await flushAnimationFrames()

    expect(useAppUIStore.getState().imageGenerateModalOpen).toBe(true)
    expect(useAppSketchStore.getState().rulersEnabled).toBe(false)

    await userEvent.keyboard('{Shift>}r{/Shift}')
    await flushAnimationFrames()
    expect(useAppSketchStore.getState().rulersEnabled).toBe(false)

    await userEvent.keyboard('{Escape}')
    await flushAnimationFrames()
    expect(useAppUIStore.getState().imageGenerateModalOpen).toBe(false)

    await userEvent.keyboard('{Shift>}r{/Shift}')
    await flushAnimationFrames()
    expect(useAppSketchStore.getState().rulersEnabled).toBe(true)

    await userEvent.keyboard('{Shift>}r{/Shift}')
    await flushAnimationFrames()
    expect(useAppSketchStore.getState().rulersEnabled).toBe(false)
  })

  it('package: LixSketchCanvas ignores Shift+R and Ctrl+S while AI Image Generator is open and resumes Shift+R after Escape', async () => {
    const onSceneChange = vi.fn()
    await render(
      <>
        <PackageLixSketchCanvas onSceneChange={onSceneChange} />
        <PackagePortalGeneratorModal />
      </>,
    )
    await flushAnimationFrames()

    await userEvent.click(page.getByTitle('Image (9)'))
    await waitForPickerReady()
    await userEvent.keyboard('{Enter}')
    await flushAnimationFrames()

    expect(usePkgUIStore.getState().imageGenerateModalOpen).toBe(true)
    expect(usePkgSketchStore.getState().rulersEnabled).toBe(false)

    await userEvent.keyboard('{Shift>}r{/Shift}')
    await flushAnimationFrames()
    expect(usePkgSketchStore.getState().rulersEnabled).toBe(false)

    await userEvent.keyboard('{Control>}s{/Control}')
    await flushAnimationFrames()
    expect(onSceneChange).not.toHaveBeenCalled()
    expect(usePkgUIStore.getState().saveStatus).toBe('idle')
    expect(document.getElementById('lixsketch-save-toast')?.classList.contains('hidden')).toBe(true)

    await userEvent.keyboard('{Escape}')
    await flushAnimationFrames()
    expect(usePkgUIStore.getState().imageGenerateModalOpen).toBe(false)

    await userEvent.keyboard('{Shift>}r{/Shift}')
    await flushAnimationFrames()
    expect(usePkgSketchStore.getState().rulersEnabled).toBe(true)

    await userEvent.keyboard('{Shift>}r{/Shift}')
    await flushAnimationFrames()
    expect(usePkgSketchStore.getState().rulersEnabled).toBe(false)
  })
})

describe('app CommandPalette opening path', () => {
  beforeEach(() => {
    resetStores()
    window.openImageFilePicker = vi.fn()
  })

  afterEach(() => {
    cleanup()
    resetStores()
    delete window.openImageFilePicker
    delete window.__showImageSourcePicker
    delete window.__spacePanActive
    delete window.__canvasCommands
  })

  it('opens ImageSourcePicker via Insert image command, focuses first option, and restores focus to Image button on Escape', async () => {
    await render(<AppHarness />)
    await flushAnimationFrames()

    await userEvent.keyboard('{Control>}/{/Control}')
    const searchInput = page.getByPlaceholder('Search canvas actions and shortcuts...')
    await expect.element(searchInput).toBeVisible()

    await userEvent.fill(searchInput, 'Insert image')
    await userEvent.click(page.getByRole('button', { name: /Insert image/i }))
    await waitForPickerReady()

    const imageBtn = document.querySelector('button[title="Image (9)"]')
    const items = Array.from(document.querySelectorAll('#image-source-picker-menu [role="menuitem"]'))
    expect(document.getElementById('image-source-picker-menu')).toBeTruthy()
    expect(imageBtn.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(items[0])

    await userEvent.keyboard('{Escape}')
    await flushAnimationFrames()

    expect(document.getElementById('image-source-picker-menu')).toBeNull()
    expect(imageBtn.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(imageBtn)
  })
})
