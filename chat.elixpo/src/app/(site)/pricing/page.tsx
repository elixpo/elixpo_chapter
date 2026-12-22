import type { Metadata } from "next";
import { Plans } from "@/components/site/plans";

export const metadata: Metadata = { title: "Pricing", description: "Free, Plus, Pro and Max plans for Elixpo Chat." };

export default function Page() {
  return (
    <>
      <header className="page-head">
        <h1>Free to start. Paid plans for heavier work.</h1>
        <p>
          Every plan has a daily credit allowance. A short reply costs a credit or two; long research, images and video
          cost more. The allowance refills at midnight UTC.
        </p>
      </header>
      <div className="page-body">
        <Plans />
      </div>
    </>
  );
}
