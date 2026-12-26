"use client";

import { useState } from "react";
import type { CatalogModel } from "@/lib/models/catalog";
import { MEDIA_ROUTES, PACKS } from "@/lib/models/packs";
import { TableWrap } from "./parts";

type Row = Pick<
  CatalogModel,
  "id" | "title" | "publisher" | "category" | "input" | "tools" | "contextLength" | "health"
>;

const USED_FOR = new Map<string, string>();
for (const [task, ids] of Object.entries(MEDIA_ROUTES)) USED_FOR.set(ids[0], task);
for (const pack of Object.values(PACKS)) USED_FOR.set(pack.models[0], `${pack.name} pack`);

export function ModelTable({ models }: { models: Row[] }) {
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const categories = ["all", ...new Set(models.map((m) => m.category))];
  const needle = query.trim().toLowerCase();
  const shown = models
    .filter(
      (m) =>
        (category === "all" || m.category === category) &&
        `${m.id} ${m.title} ${m.publisher}`.toLowerCase().includes(needle),
    )
    .sort((a, b) => Number(USED_FOR.has(b.id)) - Number(USED_FOR.has(a.id)) || a.title.localeCompare(b.title));

  return (
    <>
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Model type">
          {categories.map((name) => (
            <button type="button" key={name} aria-pressed={category === name} onClick={() => setCategory(name)}>
              {name === "3d" ? "3D" : name[0].toUpperCase() + name.slice(1)}
            </button>
          ))}
        </div>
        <input
          className="input"
          type="search"
          placeholder="Find a model"
          aria-label="Find a model"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <TableWrap label="All models" tall>
        <table>
          <thead>
            <tr>
              <th>Model</th>
              <th>Type</th>
              <th>Accepts</th>
              <th className="num">Context</th>
              <th>Health</th>
              <th>Used here for</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((model) => (
              <tr key={model.id}>
                <td>
                  <strong>{model.title}</strong>
                  <br />
                  <code>{model.id}</code>
                </td>
                <td>{model.category}</td>
                <td>{[...model.input, ...(model.tools ? ["tools"] : [])].join(", ")}</td>
                <td className="num">{model.contextLength?.toLocaleString("en") ?? ""}</td>
                <td style={{ whiteSpace: "nowrap" }}>
                  <span className={`dot dot-${model.health}`} />
                  {model.health}
                </td>
                <td>{USED_FOR.get(model.id) ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableWrap>
      {!shown.length && <p className="empty">No model matches “{query}”.</p>}
    </>
  );
}
