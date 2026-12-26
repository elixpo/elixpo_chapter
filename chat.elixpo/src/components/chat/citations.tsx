"use client";

import { createContext, useContext } from "react";
import type { AssetRef } from "@/lib/agent/events";

interface Files {
  files: AssetRef[];
  open: (asset: AssetRef, at?: string) => void;
}

/** The files a reply may cite. Without it, as in a shared chat, citations stay plain text. */
export const CitedFiles = createContext<Files | null>(null);
export const useCitedFiles = () => useContext(CitedFiles);

const PREFIX = "#file=";
interface Node {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
}

const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A Markdown plugin that turns "(report.pdf, p. 12)" into a link, for files that are in the chat. */
export function citeFiles(files: AssetRef[]) {
  const names = [...new Set(files.map((file) => file.name))].sort((a, b) => b.length - a.length);
  if (!names.length) return () => () => {};
  const pattern = new RegExp(`(${names.map(literal).join("|")}),\\s*([^();]{1,120})(?=[);])`, "g");
  const split = (value: string): Node[] | null => {
    const out: Node[] = [];
    let end = 0;
    for (const match of value.matchAll(pattern)) {
      const file = files.find((f) => f.name === match[1]);
      if (!file) continue;
      if (match.index > end) out.push({ type: "text", value: value.slice(end, match.index) });
      const url = `${PREFIX}${encodeURIComponent(file.id)}&at=${encodeURIComponent(match[2].trim())}`;
      out.push({ type: "link", url, children: [{ type: "text", value: match[0] }] });
      end = match.index + match[0].length;
    }
    if (!end) return null;
    if (end < value.length) out.push({ type: "text", value: value.slice(end) });
    return out;
  };
  const visit = (node: Node) => {
    if (!node.children || node.type === "link") return;
    node.children = node.children.flatMap((child) => {
      visit(child);
      return (child.type === "text" && split(child.value ?? "")) || [child];
    });
  };
  return () => (tree: unknown) => visit(tree as Node);
}

/** The file and place behind a link made above, or null for any other address. */
export function citedPlace(href: string | undefined, files: AssetRef[]) {
  if (!href?.startsWith(PREFIX)) return null;
  const query = new URLSearchParams(href.slice(1));
  const asset = files.find((file) => file.id === query.get("file"));
  return asset ? { asset, at: query.get("at") ?? undefined } : null;
}
