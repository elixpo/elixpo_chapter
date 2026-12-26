export default function PortfolioDataGraphic({ eyebrow, title, description, items = [], tags = [] }) {
  const visibleItems = items
    .filter((item) => item.label && Number.isFinite(Number(item.value)))
    .slice(0, 6);
  const maximum = Math.max(...visibleItems.map((item) => Number(item.value)), 1);

  if (visibleItems.length === 0) return null;

  return (
    <section className="portfolio-section portfolio-data-story" aria-label={title}>
      <div className="portfolio-data-copy">
        <p className="portfolio-eyebrow">{eyebrow}</p>
        <h2>{title}</h2>
        {description && <p style={tags.length ? { marginTop: "1.4rem", color: "var(--portfolio-muted)", lineHeight: 1.7 } : undefined}>{description}</p>}
        {tags.length > 0 && (
          <div className="portfolio-tags" style={{ gap: ".5rem", marginTop: "1.5rem" }}>
            {tags.map((tag) => <span key={tag} style={{ padding: ".5rem .8rem", fontSize: ".78rem" }}>{tag}</span>)}
          </div>
        )}
      </div>

      <div className="portfolio-data-graphic">
        <div className="portfolio-data-orbit" aria-hidden="true"><i /><i /><i /></div>
        <ol>
          {visibleItems.map((item, index) => (
            <li key={item.label}>
              <div className="portfolio-metric-heading">
                <span>{String(index + 1).padStart(2, "0")}</span>
                <strong>{item.label}</strong>
              </div>
              <div className="portfolio-metric-value">
                <b>{item.value}</b>
                <small>recorded</small>
              </div>
              <div className="portfolio-metric-track" aria-hidden="true">
                <i style={{ width: `${Math.max(4, (Number(item.value) / maximum) * 100)}%` }} />
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
