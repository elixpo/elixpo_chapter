'use client'

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { PLATFORMS, type Platform } from '@/lib/platform'
import { CommandLine } from './CopyButton'

const ORDER: Platform[] = ['macos', 'linux', 'windows']

/**
 * Install commands for the visitor's operating system. The server guesses the
 * platform from the User-Agent; the browser refines it once, unless the
 * visitor has already picked a tab.
 */
export function InstallPanel({ initialPlatform, version }: { initialPlatform: Platform; version: string }) {
  const [platform, setPlatform] = useState<Platform>(initialPlatform)
  const [picked, setPicked] = useState(false)
  const [methodId, setMethodId] = useState(PLATFORMS[initialPlatform].methods[0].id)
  const baseId = useId()
  const tabRefs = useRef<Partial<Record<Platform, HTMLButtonElement | null>>>({})
  const radioRefs = useRef<Record<string, HTMLButtonElement | null>>({})

  useEffect(() => {
    if (picked) return
    const hint = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || ''
    const detected: Platform | null = /win/i.test(hint) ? 'windows' : /mac/i.test(hint) ? 'macos' : /linux|x11|cros/i.test(hint) ? 'linux' : null
    if (detected && detected !== platform) {
      setPlatform(detected)
      setMethodId(PLATFORMS[detected].methods[0].id)
    }
    // Only on first render: later changes come from the visitor.
  }, [])

  const methods = PLATFORMS[platform].methods
  const method = methods.find(item => item.id === methodId) || methods[0]
  const panelId = `${baseId}-panel`
  const tabId = (item: Platform) => `${baseId}-tab-${item}`

  const selectPlatform = (next: Platform) => {
    setPicked(true)
    setPlatform(next)
    setMethodId(PLATFORMS[next].methods[0].id)
  }

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % ORDER.length
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + ORDER.length) % ORDER.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = ORDER.length - 1
    if (nextIndex === null) return

    event.preventDefault()
    const next = ORDER[nextIndex]
    selectPlatform(next)
    tabRefs.current[next]?.focus()
  }

  const handleRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % methods.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + methods.length) % methods.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = methods.length - 1
    }
    if (nextIndex === null) return

    event.preventDefault()
    const next = methods[nextIndex]
    setPicked(true)
    setMethodId(next.id)
    radioRefs.current[next.id]?.focus()
  }

  return <div className="install-panel" aria-labelledby="install-title">
    <div className="install-panel-head">
      <h2 id="install-title">Install Crumb</h2>
      <span className="version-chip">v{version}</span>
    <div className="segmented" role="tablist" aria-label="Operating system">
      {ORDER.map((item, index) => <button
        key={item}
        id={tabId(item)}
        ref={element => { tabRefs.current[item] = element }}
        type="button"
        role="tab"
        aria-selected={item === platform}
        aria-controls={panelId}
        tabIndex={item === platform ? 0 : -1}
        className={item === platform ? 'active' : ''}
        onClick={() => selectPlatform(item)}
        onKeyDown={event => handleTabKeyDown(event, index)}
      >{PLATFORMS[item].label}</button>)}
    </div>
    </div>
    <div
      id={panelId}
      role="tabpanel"
      aria-labelledby={tabId(platform)}
      className="install-panel-body"
    >
      <div className="install-methods" role="radiogroup" aria-label="Install method">
        {methods.map((item, index) => <button
          key={item.id}
          ref={element => { radioRefs.current[item.id] = element }}
          type="button"
          role="radio"
          aria-checked={item.id === method.id}
          tabIndex={item.id === method.id ? 0 : -1}
          className={item.id === method.id ? 'active' : ''}
          onClick={() => { setPicked(true); setMethodId(item.id) }}
          onKeyDown={event => handleRadioKeyDown(event, index)}
        >{item.label}{index === 0 && <small>Recommended</small>}</button>)}
      </div>
      <CommandLine command={method.command} />
      <p className="install-note">{method.note}</p>
    </div>
  </div>
}
