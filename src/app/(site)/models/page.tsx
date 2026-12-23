import { ModelTable } from "@/components/site/model-table";
import { TableWrap } from "@/components/site/parts";
import { Lumi } from "@/components/ui/scene";
import { findModel } from "@/lib/models/catalog";
import { CHAT_MODELS, MEDIA_ROUTES, PACKS, PAID_MEDIA_ROUTES, VOICE_MODEL } from "@/lib/models/packs";
import { getModels, recentChanges } from "@/lib/models/registry";
import { pageMetadata } from "@/lib/site";

export const metadata = pageMetadata(
  "/models",
  "Models",
  "The models Elixpo Chat uses for chat, images, video and speech, and the live list with their health.",
);
export const dynamic = "force-dynamic";

const day = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" });

export default async function Page() {
  const [models, changes] = await Promise.all([getModels(), recentChanges(30)]);
  const name = (id: string) => findModel(models, id)?.title ?? id.split("/").pop();
  const tasks = [
    ["Web search", MEDIA_ROUTES.search],
    ["Images", MEDIA_ROUTES.image],
    ["Images on Pro and Max", PAID_MEDIA_ROUTES.image],
    ["Editing a picture", MEDIA_ROUTES.edit],
    ["Video", PAID_MEDIA_ROUTES.video],
    ["Speech", MEDIA_ROUTES.speech],
    ["Music", MEDIA_ROUTES.music],
    ["Dictation", MEDIA_ROUTES.transcription],
    ["Voice calls", [VOICE_MODEL]],
  ] as const;
  return (
    <>
      <header className="page-head">
        <Lumi pose="telescope" />
        <h1>{models.length} models, checked four times a day.</h1>
        <p>The list comes from Pollinations. When a model is added, retired or changes price, it is recorded below.</p>
      </header>
      <div className="page-body">
        <h2 className="block-title">Packs</h2>
        <div className="feature-list four">
          {Object.values(PACKS).map((pack) => (
            <article className="info-card" key={pack.id}>
              <h3>{pack.name}</h3>
              <p>{pack.description}</p>
              <ol>
                {pack.models.map((id) => (
                  <li key={id}>{name(id)}</li>
                ))}
              </ol>
            </article>
          ))}
        </div>
        <p className="muted">The first model answers. The others take over in order when it is down.</p>
        <div className="grid-2 page-block">
          <section>
            <h2 className="block-title">By name</h2>
            <TableWrap label="Models you can pick by name">
              <table>
                <tbody>
                  {CHAT_MODELS.map((model) => (
                    <tr key={model.id}>
                      <td>
                        <strong>{model.name}</strong>
                      </td>
                      <td>{model.note}</td>
                      <td>{PACKS[model.pack].name}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          </section>
          <section>
            <h2 className="block-title">For each task</h2>
            <TableWrap label="Models for each task">
              <table>
                <tbody>
                  {tasks.map(([label, ids]) => (
                    <tr key={label}>
                      <td>
                        <strong>{label}</strong>
                      </td>
                      <td>{ids?.map(name).join(", then ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          </section>
        </div>
        <h2 className="block-title">Every model</h2>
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
        <h2 className="block-title">Recent changes</h2>
        {changes.length ? (
          <TableWrap label="Recent model changes">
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
          </TableWrap>
        ) : (
          <p className="empty">No changes recorded yet.</p>
        )}
      </div>
    </>
  );
}
