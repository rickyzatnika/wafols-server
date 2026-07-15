import { ConvexHttpClient } from "convex/browser";
import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.join(__dirname, "..", ".env") });

const CONVEX_URL = process.env.NEXT_PUBLIC_CONVEX_URL || "http://localhost:3000";

export const convex = new ConvexHttpClient(CONVEX_URL);

export function q(name: string) {
  return convex.query(name as any);
}

export function m(name: string) {
  return convex.mutation(name as any);
}
