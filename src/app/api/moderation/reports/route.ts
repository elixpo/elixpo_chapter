import { withOperator } from "@/lib/publish/operator";
import { openReports } from "@/lib/publish/store";
import { json } from "@/lib/server/http";

/** Open reports, oldest first. See docs/PUBLISHING.md. */
export const GET = withOperator(async () => json({ reports: await openReports() }));
