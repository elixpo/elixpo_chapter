/* Logos used on the connect flow. The Pollinations mark and lockup are the
   official MIT-licensed assets from github.com/pollinations/pollinations
   (packages/ui/src/brand), unmodified except for setting the lockup's
   fill to Pollinations' own ink colour (#110518). */

export function CrumbMark({ size = 40 }: { size?: number }) {
  return <img className="brand-mark brand-mark-crumb" src="/icon-192.png" alt="Crumb" width={size} height={size} />
}

/** The Pollinations lotus mark on a tile, sized like an app icon. */
export function PollinationsMark({ size = 40, inverse = false }: { size?: number; inverse?: boolean }) {
  return <span className={`brand-mark brand-mark-pollinations${inverse ? ' inverse' : ''}`} style={{ width: size, height: size }}>
    <img src={inverse ? '/brand/pollinations-mark-white.svg' : '/brand/pollinations-mark.svg'} alt="Pollinations" width={size} height={size} />
  </span>
}

/** The bare lotus mark, for inline use next to text. */
export function PollinationsGlyph({ size = 16, inverse = false }: { size?: number; inverse?: boolean }) {
  return <img className="pollinations-glyph" src={inverse ? '/brand/pollinations-mark-white.svg' : '/brand/pollinations-mark.svg'} alt="" width={size} height={size} />
}

/** The official "pollinations.ai" horizontal lockup. */
export function PollinationsLockup({ height = 24 }: { height?: number }) {
  return <img className="pollinations-lockup" src="/brand/pollinations-lockup.svg" alt="pollinations.ai" height={height} width={Math.round(height * 858.891 / 105.6)} />
}

/** Crumb and Pollinations side by side, joined by the connection state. */
export function ConnectionPair({ connected, size = 56 }: { connected: boolean; size?: number }) {
  return <div className={`connection-pair${connected ? ' connected' : ''}`} role="img" aria-label={connected ? 'Crumb is connected to Pollinations' : 'Crumb is not connected to Pollinations yet'}>
    <CrumbMark size={size} />
    <span className="connection-link" aria-hidden="true"><i /><b>{connected
      ? <svg viewBox="0 0 16 16"><path d="m3.5 8.5 3 3 6-7" /></svg>
      : <svg viewBox="0 0 16 16"><path d="M6 10 10 6M5 7.5 3.8 8.7a2.5 2.5 0 0 0 3.5 3.5L8.5 11M11 8.5l1.2-1.2a2.5 2.5 0 0 0-3.5-3.5L7.5 5" /></svg>}</b><i /></span>
    <PollinationsMark size={size} />
  </div>
}
