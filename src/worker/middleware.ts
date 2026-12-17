import type { Ctx } from "./router";
import { error } from "./lib/json";
import {
  RENEW_THRESHOLD_S,
  SESSION_COOKIE,
  getCookie,
  mintSessionJwt,
  sessionCookie,
  sessionTtlDays,
  verifySessionJwt,
} from "./lib/auth";

/**
 * Session gate applied to every /api/* route (except health and auth) and to
 * all /media/* routes. Returns a 401 Response to short-circuit the request,
 * or null to let it through.
 *
 * Sliding renewal: when the token is within 7 days of expiry, a fresh cookie
 * is staged on ctx.renewCookie; the entry point appends it to the response so
 * active members are effectively never logged out.
 */
export async function requireSession(ctx: Ctx): Promise<Response | null> {
  // A share token grants access only to its own live image. Keep this check
  // in the gate so public links do not turn the media route into an open read.
  if (await isValidPublicShareRequest(ctx)) return null;

  const token = getCookie(ctx.req, SESSION_COOKIE);
  if (!token) return error("Not authenticated", 401);

  const claims = await verifySessionJwt(ctx.env.JWT_SECRET, token);
  if (!claims) return error("Not authenticated", 401);

  const nowS = Math.floor(Date.now() / 1000);
  if (claims.exp - nowS < RENEW_THRESHOLD_S) {
    const ttlDays = sessionTtlDays(ctx.env);
    const fresh = await mintSessionJwt(ctx.env.JWT_SECRET, ttlDays);
    ctx.renewCookie = sessionCookie(
      fresh,
      ttlDays * 24 * 60 * 60,
      ctx.url.protocol === "https:",
    );
  }
  return null;
}

async function isValidPublicShareRequest(ctx: Ctx): Promise<boolean> {
  if (ctx.req.method !== "GET") return false;

  const path = ctx.url.pathname;
  const apiMatch = /^\/api\/share\/([a-f0-9]{24})$/.exec(path);
  const mediaRequest = path.startsWith("/media/");
  if (!apiMatch && !mediaRequest) return false;

  const shareToken = apiMatch?.[1] ?? ctx.url.searchParams.get("share_token");
  if (!shareToken || !/^[a-f0-9]{24}$/.test(shareToken)) return false;

  let query = `SELECT 1 AS valid
    FROM shares s
    JOIN share_images si ON si.share_id = s.id
    JOIN images i ON i.id = si.image_id
    WHERE s.token = ? AND i.deleted_at IS NULL
      AND (s.expires_at IS NULL OR s.expires_at > ?)`;
  const values: (string | number)[] = [shareToken, Date.now()];

  if (mediaRequest) {
    const parts = path.split("/").filter(Boolean);
    const key = parts.slice(1).join("/");
    if (!key) return false;
    query += " AND i.r2_key = ?";
    values.push(key);
  }

  const match = await ctx.env.DB.prepare(query).bind(...values).first<{ valid: number }>();
  return match !== null;
}
