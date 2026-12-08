import type { APIRoute } from "astro";
import { cms } from "@/lib/cms";

export const GET: APIRoute = async () => {
  const entries = await cms.searchIndex();
  return Response.json(entries);
};
