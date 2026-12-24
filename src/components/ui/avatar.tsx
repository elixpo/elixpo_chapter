"use client";

import { useState } from "react";

/** The person's picture, or their initial when there is none or it fails to load. */
export function Avatar({ name, src, size = 36 }: { name: string; src?: string | null; size?: number }) {
  const [failed, setFailed] = useState(false);
  const style = { width: size, height: size, fontSize: size * 0.42 };
  const picture = src && !failed;
  // The initial is drawn by CSS, so it does not become part of a button's name.
  const initial = picture ? undefined : (name.trim()[0] ?? "?").toUpperCase();
  return (
    <span className="avatar" style={style} data-initial={initial} aria-hidden="true">
      {picture && <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} />}
    </span>
  );
}
