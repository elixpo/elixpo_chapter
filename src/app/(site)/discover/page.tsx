import { Forecast } from "@/components/site/forecast";
import { Lumi } from "@/components/ui/scene";
import { pageMetadata } from "@/lib/site";

export const metadata = pageMetadata(
  "/discover",
  "Weather",
  "The weather now and the forecast for the week ahead, for any city.",
);

export default function Page() {
  return (
    <>
      <header className="page-head">
        <Lumi pose="rain" />
        <h1>The week outside.</h1>
        <p>A seven day forecast for where you are, or for any city.</p>
      </header>
      <div className="page-body">
        <Forecast />
      </div>
    </>
  );
}
