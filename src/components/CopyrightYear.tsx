"use client";

import { useSyncExternalStore } from "react";

// The site is a static export, so a year worked out while rendering is the build year.
// The HTML keeps the build year; in the browser the visitor's current year is used.
const BUILD_YEAR = new Date().getFullYear();
const subscribe = () => () => {};
const currentYear = () => new Date().getFullYear();
const buildYear = () => BUILD_YEAR;

export function CopyrightYear({ since }: { since?: number }) {
  const year = useSyncExternalStore(subscribe, currentYear, buildYear);
  return <>{since && since < year ? `${since}–${year}` : year}</>;
}
