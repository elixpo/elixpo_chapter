'use client'

import { useEffect, useState } from 'react'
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

  return <div className="install-panel" aria-labelledby="install-title">
    <div className="install-panel-head">
      <h2 id="install-title">Install Crumb</h2>
      <span className="version-chip">v{version}</span>
    <div className="segmented" role="tablist" aria-label="Operating system">
      {ORDER.map(item => <button
        key={item}
        type="button"
        role="tab"
        aria-selected={item === platform}
        className={item === platform ? 'active' : ''}
        onClick={() => { setPicked(true); setPlatform(item); setMethodId(PLATFORMS[item].methods[0].id) }}
      >{PLATFORMS[item].label}</button>)}
    </div>
    </div>
    <div className="install-methods" role="radiogroup" aria-label="Install method">
      {methods.map((item, index) => <button
        key={item.id}
        type="button"
        role="radio"
        aria-checked={item.id === method.id}
        className={item.id === method.id ? 'active' : ''}
        onClick={() => { setPicked(true); setMethodId(item.id) }}
      >{item.label}{index === 0 && <small>Recommended</small>}</button>)}
    </div>
    <CommandLine command={method.command} />
    <p className="install-note">{method.note}</p>
  </div>
}
