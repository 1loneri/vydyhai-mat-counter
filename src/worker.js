// Cloudflare Worker backend bootstrap. Twitch EventSub and counter API are not yet configured.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      try {
        const result = await env.DB.prepare("SELECT 1 AS ok").first();
        return Response.json({ worker: "ok", database: result?.ok === 1 ? "ok" : "unavailable", twitch: "not_configured" });
      } catch (error) {
        return Response.json({ worker: "ok", database: "error", twitch: "not_configured" }, { status: 503 });
      }
    }
    return Response.json({ message: "Vydyhai backend initialized", status: "setup_required" });
  }
};
