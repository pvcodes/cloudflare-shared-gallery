import { Router, type Ctx } from "./router";
import { error, json } from "./lib/json";
import { sanitizeDisplayName } from "./lib/displayName";
import { requireSession } from "./middleware";
const router = new Router();

router.get("/api/health", () => json({ ok: true }));

/**
 * Route registration happens in the phase modules; they attach themselves to
 * the shared router instance at module load.
 */
import { registerAuthRoutes } from "./routes/auth";
import { registerImageRoutes } from "./routes/images";
import { registerCollectionRoutes } from "./routes/collections";
import { registerMediaRoutes } from "./routes/media";
import { registerStatsRoutes } from "./routes/stats";
import { registerShareRoutes } from "./routes/share";
registerAuthRoutes(router);
registerImageRoutes(router);
registerCollectionRoutes(router);
registerMediaRoutes(router);
registerStatsRoutes(router);
registerShareRoutes(router);

/** Paths that never require a session: health probe, auth, and share pages/API. */
function isPublicPath(path: string): boolean {
  return (
    path === "/api/health" ||
    path.startsWith("/api/auth/") ||
    path.startsWith("/api/share/") ||
    path.startsWith("/share/")
  );
}

export default {
  async fetch(request, env, exec): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    const isApi = path === "/api" || path.startsWith("/api/");
    const isMedia = path === "/media" || path.startsWith("/media/");
    if (!isApi && !isMedia && !path.startsWith("/share/")) {
      return env.ASSETS.fetch(request);
    }

    const ctx: Ctx = {
      req: request,
      env,
      exec,
      url,
      params: {},
      displayName: sanitizeDisplayName(request.headers.get("X-Gallery-User")),
    };

    try {
      // Session gate: everything under /api/* and /media/* except health/auth.
      // /share/* paths are fully public. /media/* with a valid share_token that
      // maps to the requested key is also public — no password required.
      if (!isPublicPath(path)) {
        const denied = await requireSession(ctx);
        if (denied) return denied;
      }

      const match = router.match(request.method, path);
      if (!match) return error("Not found", 404);
      ctx.params = match.params;

      let response = await match.handler(ctx);

      if (isApi && ctx.renewCookie && !response.headers.has("Set-Cookie")) {
        response = new Response(response.body, response);
        response.headers.append("Set-Cookie", ctx.renewCookie);
      }
      return response;
    } catch (err) {
      console.error("Unhandled error", { path, method: request.method, err });
      return error("Internal server error", 500);
    }
  },
} satisfies ExportedHandler<Env>;
