import { Download, FileText } from "lucide-react";
import type { AssetRef } from "@/lib/agent/events";

export const assetUrl = (id: string) => `/api/assets/${id}`;

export function Player({ asset }: { asset: AssetRef }) {
  const src = assetUrl(asset.id);
  if (asset.kind === "image") return <img src={src} alt={asset.prompt || asset.name} />;
  // biome-ignore lint/a11y/useMediaCaption: generated media has no caption track
  if (asset.kind === "video") return <video src={src} controls playsInline preload="metadata" />;
  // biome-ignore lint/a11y/useMediaCaption: the spoken text is shown with it
  if (asset.kind === "audio") return <audio src={src} controls preload="metadata" />;
  return (
    <span className="attachment">
      <FileText size={16} />
      <span>{asset.name}</span>
    </span>
  );
}

export function AssetFigure({ asset }: { asset: AssetRef }) {
  return (
    <figure className="media">
      <Player asset={asset} />
      <figcaption>
        <a className="btn btn-small" href={`${assetUrl(asset.id)}?download`}>
          <Download size={14} /> Download
        </a>
        {asset.prompt && <span className="clamp">{asset.prompt}</span>}
      </figcaption>
    </figure>
  );
}
