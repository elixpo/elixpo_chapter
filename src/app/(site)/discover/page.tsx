import type { Metadata } from "next";
import { Forecast } from "@/components/site/forecast";

export const metadata: Metadata = { title: "Weather", description: "The forecast for the week ahead." };

export default function Page() {
  return (
    <>
      <header className="page-head">
        <h1>The week outside.</h1>
        <p>A seven day forecast for where you are, or for any city.</p>
      </header>
      <div className="page-body">
        <Forecast />
      </div>
    </>
  );
}
