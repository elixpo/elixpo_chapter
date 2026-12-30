import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { page, userEvent } from '@vitest/browser/context'
import { cleanup, render } from 'vitest-browser-react'

import AppShapeSidebar, { ToolbarButton as AppToolbarButton } from '@/components/sidebars/ShapeSidebar.jsx'
import useAppSketchStore, { TOOLS as APP_TOOLS } from '@/store/useSketchStore.js'
import PackageShapeSidebar, { ToolbarButton as PackageToolbarButton } from '../../src/react/components/sidebars/ShapeSidebar.jsx'
import usePackageSketchStore, { TOOLS as PACKAGE_TOOLS } from '../../src/react/store/useSketchStore.js'

const implementations = [
  { name: 'app', Sidebar: AppShapeSidebar, ToolbarButton: AppToolbarButton, store: useAppSketchStore, tools: APP_TOOLS },
  { name: 'package', Sidebar: PackageShapeSidebar, ToolbarButton: PackageToolbarButton, store: usePackageSketchStore, tools: PACKAGE_TOOLS },
]

for (const { name, Sidebar, ToolbarButton, store, tools } of implementations) {
  describe(`${name} shape sidebar keyboard accessibility`, () => {
    function Harness() {
      const activeTool = store((s) => s.activeTool)
      return (
        <>
          <button type="button" id="before-sidebar">Before sidebar</button>
          <Sidebar visible={activeTool === tools.RECTANGLE}>
            <ToolbarButton tooltip="Stroke color">
              <button type="button">Choose color</button>
            </ToolbarButton>
            <button type="button">Stroke width</button>
          </Sidebar>
          <button type="button" id="after-sidebar">After sidebar</button>
        </>
      )
    }

    beforeEach(() => store.setState({ activeTool: tools.SELECT, viewMode: false }))
    afterEach(() => {
      cleanup()
      store.setState({ activeTool: tools.SELECT, viewMode: false })
    })

    async function assertSidebarSkipped() {
      const before = document.getElementById('before-sidebar')
      const after = document.getElementById('after-sidebar')
      before.focus()
      await userEvent.tab()
      expect(document.activeElement).toBe(after)
      await userEvent.tab({ shift: true })
      expect(document.activeElement).toBe(before)
      await expect.element(page.getByRole('button', { name: 'Stroke color' })).not.toBeInTheDocument()
    }

    it('skips hidden formatting controls in both tab directions', async () => {
      await render(<Harness />)
      await assertSidebarSkipped()
    })

    it('restores keyboard access when visible and skips controls in view mode', async () => {
      store.setState({ activeTool: tools.RECTANGLE })
      await render(<Harness />)
      const before = document.getElementById('before-sidebar')
      before.focus()
      await userEvent.tab()
      await expect.element(page.getByRole('button', { name: 'Stroke color' })).toHaveFocus()
      await userEvent.tab()
      await expect.element(page.getByRole('button', { name: 'Stroke width' })).toHaveFocus()

      store.setState({ viewMode: true })
      await assertSidebarSkipped()

      store.setState({ viewMode: false })
      before.focus()
      await userEvent.tab()
      await expect.element(page.getByRole('button', { name: 'Stroke color' })).toHaveFocus()
    })

    it('closes a portaled popover when the sidebar is hidden and does not reopen it', async () => {
      store.setState({ activeTool: tools.RECTANGLE })
      await render(<Harness />)
      const strokeColor = page.getByRole('button', { name: 'Stroke color' })
      const colorOption = page.getByRole('button', { name: 'Choose color' })
      await strokeColor.click()
      await expect.element(colorOption).toBeVisible()

      store.setState({ activeTool: tools.SELECT })
      await expect.element(colorOption).not.toBeInTheDocument()
      await assertSidebarSkipped()

      store.setState({ activeTool: tools.RECTANGLE })
      await expect.element(strokeColor).toHaveAttribute('aria-expanded', 'false')
      await expect.element(colorOption).not.toBeInTheDocument()
    })
  })
}
