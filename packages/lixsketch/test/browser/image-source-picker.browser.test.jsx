import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from '@vitest/browser/context'
import { cleanup, render } from 'vitest-browser-react'

import AppImageSourcePicker from '@/components/canvas/ImageSourcePicker.jsx'
import AppToolbar from '@/components/toolbar/Toolbar.jsx'
import AppCommandPalette from '@/components/modals/CommandPalette.jsx'
import AppImageGenerateModal from '@/components/modals/ImageGenerateModal.jsx'
import useAppKeyboardShortcuts from '@/hooks/useKeyboardShortcuts.js'
import useAppSketchStore, { TOOLS as APP_TOOLS } from '@/store/useSketchStore.js'
import useAppUIStore from '@/store/useUIStore.js'

import PackageImageSourcePicker from '../../src/react/components/canvas/ImageSourcePicker.jsx'
import PackageToolbar from '../../src/react/components/Toolbar.jsx'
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

function AppHarness() {
  useAppKeyboardShortcuts()
  return (
    <main>
      <AppToolbar />
      <AppImageSourcePicker />
      <AppCommandPalette />
      <AppImageGenerateModal />
    </main>
  )
}

function PackageHarness() {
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
      <PackageToolbar />
      <PackageImageSourcePicker />
    </main>
  )
}

const IMPLEMENTATIONS = [
  {
    name: 'app',
    Harness: AppHarness,
    sketchStore: useAppSketchStore,
    uiStore: useAppUIStore,
    TOOLS: APP_TOOLS,
    prevButtonTitle: 'Freehand (P or 7)',
    nextButtonTitle: 'Icon (I)',
    hasGenerateModalUI: true,
  },
  {
    name: 'package',
    Harness: PackageHarness,
    sketchStore: usePkgSketchStore,
    uiStore: usePkgUIStore,
    TOOLS: PKG_TOOLS,
    prevButtonTitle: 'Freehand (P)',
    nextButtonTitle: 'Icon (I)',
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
