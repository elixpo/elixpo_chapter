import { withUser } from "@/lib/server/http";
import { getSkill } from "@/lib/skills/store";
import { exportSkill } from "@/lib/skills/upload";

type P = { id: string };

export const GET = withUser<P>(async (_request, user, { id }) => {
  const { name, files } = await getSkill(user.id, id);
  return new Response(exportSkill(name, files), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${name}.zip"`,
      "Cache-Control": "private, no-store",
    },
  });
});
