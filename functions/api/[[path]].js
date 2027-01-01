const json = (data, status = 200) => Response.json(data, {
  status,
  headers: { "Cache-Control": "no-store" }
});

function authorized(request, env) {
  const expected = env.ADMIN_PASSWORD;
  const header = request.headers.get("Authorization") || "";
  if (!expected || !header.startsWith("Basic ")) return false;

  try {
    const decoded = atob(header.slice(6));
    const colon = decoded.indexOf(":");
    const supplied = colon >= 0 ? decoded.slice(colon + 1) : "";
    return supplied.length === expected.length &&
      [...supplied].every((ch, i) => ch === expected[i]);
  } catch {
    return false;
  }
}

function deviceFromAgent(agent = "") {
  const value = agent.toLowerCase();
  if (value.includes("tablet") || value.includes("ipad")) return "Tablet";
  if (["mobile", "android", "iphone"].some(x => value.includes(x))) return "Mobile";
  return "Desktop";
}

async function listEvents(kv) {
  const keys = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: "event-", cursor, limit: 1000 });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  const events = await Promise.all(keys.map(k => kv.get(k.name, "json")));
  return events.filter(Boolean).sort((a, b) =>
    String(b.created_at).localeCompare(String(a.created_at))
  ).slice(0, 500);
}

export async function onRequest({ request, env }) {
  if (!env.AI_KING_ANALYTICS) {
    return json({ error: "Analytics storage is not configured." }, 503);
  }

  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/api/analytics" && request.method === "POST") {
    let body;
    try { body = await request.json(); }
    catch { return json({ error: "Invalid event." }, 400); }

    const query = typeof body.query === "string"
      ? body.query.replace(/\s+/g, " ").trim().slice(0, 2000) : "";
    const name = typeof body.name === "string"
      ? body.name.replace(/\s+/g, " ").trim().slice(0, 80) : "";

    if (body.consent !== true || !query || !name) {
      return json({ recorded: false });
    }

    const cookie = request.headers.get("Cookie") || "";
    const match = cookie.match(/(?:^|;\s*)ai_king_visitor=([A-Za-z0-9_-]{10,100})/);
    const visitorId = match ? match[1] : crypto.randomUUID().replace(/-/g, "");
    const event = {
      visitor_id: visitorId,
      visitor_name: name,
      query,
      created_at: new Date().toISOString(),
      device: deviceFromAgent(request.headers.get("User-Agent") || ""),
      location: [
        request.cf?.city,
        request.cf?.region,
        request.cf?.country
      ].filter(Boolean).join(", ") || "Unavailable",
      ip_address: request.headers.get("CF-Connecting-IP") || "Unavailable",
      consent_version: "2027-01-01"
    };

    const key = `event-${Date.now()}-${crypto.randomUUID()}`;
    await env.AI_KING_ANALYTICS.put(key, JSON.stringify(event));

    const headers = new Headers({ "Cache-Control": "no-store" });
    if (!match) {
      headers.append("Set-Cookie",
        `ai_king_visitor=${visitorId}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`);
    }
    return Response.json({ recorded: true }, { headers });
  }

  if (path === "/api/admin/events" &&
      (request.method === "GET" || request.method === "DELETE")) {
    if (!authorized(request, env)) {
      return new Response("Admin authentication required.", {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Basic realm="AI King Analytics"',
          "Cache-Control": "no-store"
        }
      });
    }

    if (request.method === "GET") {
      const events = await listEvents(env.AI_KING_ANALYTICS);
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      return json({
        summary: {
          total: events.length,
          unique_visitors: new Set(events.map(e => e.visitor_id)).size,
          last_24_hours: events.filter(e => Date.parse(e.created_at) >= cutoff).length
        },
        events
      });
    }

    let deleted = 0;
    let cursor;
    do {
      const page = await env.AI_KING_ANALYTICS.list({
        prefix: "event-", cursor, limit: 1000
      });
      await Promise.all(page.keys.map(k => env.AI_KING_ANALYTICS.delete(k.name)));
      deleted += page.keys.length;
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);

    return json({ success: true, deleted, message: "All search records cleared." });
  }

  return json({ error: "Not found." }, 404);
}
