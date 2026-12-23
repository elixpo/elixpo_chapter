import type { Metadata } from "next";
import { ModelTable } from "@/components/site/model-table";
import { getModels, recentChanges } from "@/lib/models/registry";

export const metadata: Metadata = {
  title: "Models",
  description: "The live list of models Elixpo Chat can use, with health and price.",
};
export const dynamic = "force-dynamic";

const day = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" });

export default async function Page() {
  const [models, changes] = await Promise.all([getModels(), recentChanges(30)]);
  return (
    <>
      <header className="page-head">
        <h1>{models.length} models, checked four times a day.</h1>
        <p>The list comes from Pollinations. When a model is added, retired or changes price, it is recorded below.</p>
      </header>
      <div className="page-body">
        <ModelTable
          models={models.map(({ id, title, publisher, category, input, tools, contextLength, health }) => ({
            id,
            title,
            publisher,
            category,
            input,
            tools,
            contextLength,
            health,
          }))}
        />
        <h2 style={{ margin: "4rem 0 1rem", fontSize: "2rem", letterSpacing: "-0.05em" }}>Recent changes</h2>
        {changes.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Model</th>
                  <th>Change</th>
                </tr>
              </thead>
              <tbody>
                {changes.map((change) => (
                  <tr key={`${change.model_id}-${change.seen_at}-${change.change}`}>
                    <td>{day.format(change.seen_at)}</td>
                    <td>
                      <code>{change.model_id}</code>
                    </td>
                    <td>
                      {change.change}
                      {change.detail ? `: ${change.detail}` : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="empty">No changes recorded yet.</p>
        )}
      </div>
    </>
  );
}
