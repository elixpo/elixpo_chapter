import { listPublished } from "@/lib/publish/store";
import { json, withUser } from "@/lib/server/http";

export const GET = withUser(async (_request, user) => json({ published: await listPublished(user.id) }));
