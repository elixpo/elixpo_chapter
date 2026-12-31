"use client"

import { ALIGN_BUTTONS, DISTRIBUTE_BUTTONS } from '@elixpo/lixsketch/src/core/AlignDistributeMeta.js'

function AlignIcon({ paths }) {
  return (
    <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" aria-hidden="true">
      {paths.map((item) =>
        item.stroke ? (
          <path
            key={item.d}
            d={item.d}
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            fill="none"
          />
        ) : (
          <rect
            key={`${item.x}-${item.y}-${item.width}-${item.height}`}
            x={item.x}
            y={item.y}
            width={item.width}
            height={item.height}
            rx={item.rx}
            fill="currentColor"
            opacity="0.85"
          />
        )
      )}
    </svg>
  )
}

export default function AlignDistributeGroup({ canDistribute = false, onAction, compact = false }) {
  const handleAlign = (mode) => {
    window.__canvasCommands?.alignSelection?.(mode)
    onAction?.()
  }

  const handleDistribute = (axis) => {
    if (!canDistribute) return
    window.__canvasCommands?.distributeSelection?.(axis)
    onAction?.()
  }

  const btnClass = compact
    ? 'w-6 h-6 flex items-center justify-center rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary transition-colors cursor-pointer'
    : 'w-6 h-6 flex items-center justify-center rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary transition-all duration-150 cursor-pointer'

  return (
    <div className="flex items-center gap-0.5">
      {ALIGN_BUTTONS.map((btn) => (
        <button
          key={btn.mode}
          type="button"
          onClick={() => handleAlign(btn.mode)}
          title={btn.label}
          aria-label={btn.label}
          className={btnClass}
        >
          <AlignIcon paths={btn.paths} />
        </button>
      ))}
      <div className="w-px h-4 bg-border-light mx-0.5" />
      {DISTRIBUTE_BUTTONS.map((btn) => (
        <button
          key={btn.axis}
          type="button"
          disabled={!canDistribute}
          onClick={() => handleDistribute(btn.axis)}
          title={canDistribute ? btn.label : `${btn.label} (select 3+ shapes)`}
          aria-label={btn.label}
          className={`${btnClass} ${!canDistribute ? 'opacity-35 cursor-not-allowed hover:bg-transparent hover:text-text-secondary' : ''}`}
        >
          <AlignIcon paths={btn.paths} />
        </button>
      ))}
    </div>
  )
}
