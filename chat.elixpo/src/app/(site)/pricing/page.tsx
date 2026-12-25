import { Check, Minus } from "lucide-react";
import { JsonLd, Questions, TableWrap } from "@/components/site/parts";
import { CreditPacks, Plans } from "@/components/site/plans";
import { Lumi } from "@/components/ui/scene";
import { creditsFor, PLANS, type Plan, type Usage } from "@/lib/billing/plans";
import { findModel } from "@/lib/models/catalog";
import { type MediaTask, PACKS, VOICE_MODEL } from "@/lib/models/packs";
import { getModels, modelsForPack, modelsForTask } from "@/lib/models/registry";
import { faqJsonLd, HELP, pageMetadata } from "@/lib/site";

export const metadata = pageMetadata(
  "/pricing",
  "Pricing",
  "Free, Plus, Pro and Max plans for Elixpo Chat, with the credit cost of replies, images and video.",
);
export const dynamic = "force-dynamic";

const ROWS: [label: string, value: (plan: Plan) => string | boolean][] = [
  ["Credits a day", (plan) => plan.dailyCredits.toLocaleString("en")],
  ...Object.values(PACKS).map((pack): [string, (plan: Plan) => boolean] => [
    `${pack.name} pack`,
    (plan) => plan.packs.includes(pack.id),
  ]),
  ["Web search with sources", () => true],
  ["Images", (plan) => (plan.video ? "Stronger model" : "Fast model")],
  ["Video", (plan) => plan.video],
  ["Research reports a day", (plan) => String(plan.research.perDay)],
  ["Scheduled tasks", (plan) => String(plan.tasks)],
  ["Code sessions kept", (plan) => String(plan.sandbox.kept)],
  ["Longest code request", (plan) => `${plan.sandbox.turnMinutes} minutes`],
  ["Voice calls, dictation and reading aloud", () => true],
  ["Projects, memory, artifacts and skills", () => true],
  ["Connected apps, such as LixBlogs", () => true],
  ["Your own Cloudinary storage", () => true],
];

/** Typical costs at today's model prices. A model that is unavailable is left out. */
async function typicalCosts() {
  const pack = async (id: "quick" | "balanced" | "deep", usage: Usage) =>
    (await modelsForPack(id))[0] && creditsFor((await modelsForPack(id))[0], usage);
  const task = async (id: MediaTask, usage: Usage, paid = false) => {
    const [model] = await modelsForTask(id, undefined, paid);
    return model && creditsFor(model, usage);
  };
  const reply = { inputTokens: 3000, outputTokens: 400 };
  const costs = await Promise.all([
    pack("quick", reply),
    pack("balanced", reply),
    pack("deep", { inputTokens: 30_000, outputTokens: 3000 }),
    task("image", { images: 1 }),
    task("image", { images: 1 }, true),
    task("video", { seconds: 5 }, true),
    getModels().then((all) => {
      const model = findModel(all, VOICE_MODEL);
      return model && creditsFor(model, { inputTokens: 3000, audioInputTokens: 900, audioOutputTokens: 600 });
    }),
  ]);
  return [
    "A short reply, Quick",
    "A short reply, Balanced",
    "A long research answer, Deep",
    "An image on Free and Plus",
    "An image on Pro and Max",
    "A five-second video",
    "A minute of a voice call",
  ].flatMap((label, index) => (costs[index] ? [{ label, credits: costs[index] }] : []));
}

export default async function Page() {
  const costs = await typicalCosts();
  const plans = Object.values(PLANS);
  const questions = HELP.find((group) => group.id === "credits")?.questions ?? [];
  return (
    <>
      <JsonLd data={faqJsonLd(questions)} />
      <header className="page-head">
        <Lumi pose="gift" />
        <h1>Free to start. Paid plans for heavier work.</h1>
        <p>Every plan has a daily credit allowance that refills at midnight UTC.</p>
      </header>
      <div className="page-body">
        <Plans />
        <div className="with-aside page-block" id="extra">
          <div>
            <h2>Extra credits</h2>
            <p className="muted">
              For a busy day. Bought once, on any plan. They are used only after the daily credits, and they do not
              expire.
            </p>
          </div>
          <CreditPacks />
        </div>
        <div className="with-aside page-block">
          <div>
            <h2>What a credit buys</h2>
            <p className="muted">Typical costs at today's model prices. Longer messages and files cost more.</p>
          </div>
          <TableWrap label="Typical costs">
            <table>
              <tbody>
                {costs.map(({ label, credits }) => (
                  <tr key={label}>
                    <td>{label}</td>
                    <td className="num">
                      {credits.toLocaleString("en")} {credits === 1 ? "credit" : "credits"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        </div>
        <section className="page-block">
          <h2>Compare the plans</h2>
          <TableWrap label="Plan comparison">
            <table className="compare">
              <thead>
                <tr>
                  <th>
                    <span className="sr-only">Feature</span>
                  </th>
                  {plans.map((plan) => (
                    <th key={plan.id}>{plan.name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ROWS.map(([label, value]) => (
                  <tr key={label}>
                    <td>{label}</td>
                    {plans.map((plan) => {
                      const cell = value(plan);
                      return (
                        <td key={plan.id}>
                          {cell === true && <Check size={17} role="img" aria-label="Yes" />}
                          {cell === false && <Minus size={17} role="img" aria-label="No" />}
                          {typeof cell === "string" && cell}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        </section>
        <div className="with-aside page-block">
          <h2>Questions about plans</h2>
          <Questions items={questions} />
        </div>
      </div>
    </>
  );
}
