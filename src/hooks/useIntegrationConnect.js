'use client'

import { useCallback, useState } from 'react'
import useAuthStore from '@/store/useAuthStore'

export default function useIntegrationConnect(connectPath) {
  const init = useAuthStore((state) => state.init)
  const [connecting, setConnecting] = useState(false)

  const connect = useCallback(async (event) => {
    // Let the browser handle Ctrl/Cmd/Shift/Alt-click and middle-click itself,
    // so the connect link opens in a new tab or window instead of navigating here.
    if (
      event &&
      (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
    ) {
      return
    }
    event?.preventDefault()
    if (connecting) return
    setConnecting(true)
    try {
      // The connect route is a top-level navigation, so it can only read the
      // HttpOnly session cookie. Wait for the auth store to mirror the current
      // token into that cookie before leaving the page.
      await init()
    } catch {
      // The route can still refresh the session or ask the user to sign in.
    }
    window.location.assign(connectPath)
  }, [connectPath, connecting, init])

  return { connect, connecting }
}
