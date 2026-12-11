
const crypto = require("node:crypto");
const { connectLambda, getStore } = require("@netlify/blobs");

const MAX_QUERY_LENGTH = 2000;
const STORE_NAME = "ai-king-analytics";

function json(statusCode, payload, headers = {}) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
    body: JSON.stringify(payload),
  };
}

function visitorIdFromCookie(cookieHeader) {
  const match = (cookieHeader || "").match(
    /(?:^|;\s*)ai_king_visitor=([^;]+)/
  );

  if (match && /^[A-Za-z0-9_-]{10,100}$/.test(match[1])) {
    return { value: match[1], isNew: false };
  }

  return {
    value: crypto.randomBytes(18).toString("base64url"),
    isNew: true,
  };
}

function deviceFromUserAgent(userAgent = "") {
  const agent = userAgent.toLowerCase();

  if (agent.includes("tablet") || agent.includes("ipad")) {
    return "Tablet";
  }

  if (["mobile", "android", "iphone"].some(
    (token) => agent.includes(token)
  )) {
    return "Mobile";
  }

  return "Desktop";
}

function cleanQuery(value) {
  if (typeof value !== "string") return "";

  return value
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_QUERY_LENGTH);
}

function cleanVisitorName(value) {
  if (typeof value !== "string") return "";

  return value
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function getVisitorIp(event) {
  const ip =
    event.headers?.["x-nf-client-connection-ip"] ||
    event.headers?.["X-Nf-Client-Connection-Ip"] ||
    "";

  if (typeof ip !== "string") {
    return "Unavailable";
  }

  const cleaned = ip.trim();

  if (
    cleaned.length > 45 ||
    !/^[0-9a-fA-F:.]+$/.test(cleaned)
  ) {
    return "Unavailable";
  }

  return cleaned || "Unavailable";
}

function getVisitorLocation(event) {
  try {
    const raw =
      event.headers?.["x-ai-king-location"] ||
      event.headers?.["X-Ai-King-Location"] ||
      "{}";

    const data = JSON.parse(raw);

    function clean(value) {
      if (typeof value !== "string") return "";

      return value
        .replace(/[<>]/g, "")
        .trim()
        .slice(0, 80);
    }

    const parts = [
      clean(data.city),
      clean(data.region),
      clean(data.country),
    ].filter(Boolean);

    return parts.length
      ? parts.join(", ")
      : "Unavailable";
  } catch {
    return "Unavailable";
  }
}

function adminIsAuthorized(event) {
  const password = process.env.ADMIN_PASSWORD || "";

  const header =
    event.headers?.authorization ||
    event.headers?.Authorization ||
    "";

  if (!password || !header.startsWith("Basic ")) {
    return false;
  }

  try {
    const decoded = Buffer
      .from(header.slice(6), "base64")
      .toString("utf8");

    const separator = decoded.indexOf(":");

    const supplied =
      separator >= 0
        ? decoded.slice(separator + 1)
        : "";

    return supplied.length === password.length &&
      crypto.timingSafeEqual(
        Buffer.from(supplied),
        Buffer.from(password)
      );
  } catch {
    return false;
  }
}

function requireAdmin(event) {
  if (adminIsAuthorized(event)) return null;

  return {
    statusCode: 401,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "WWW-Authenticate": 'Basic realm="AI King Analytics"',
      "Cache-Control": "no-store",
    },
    body: "Admin authentication required.",
  };
}

async function listEvents(store) {
  const events = [];

  for await (const page of store.list({
    prefix: "event-",
    paginate: true,
  })) {
    for (const blob of page.blobs) {
      const event = await store.get(blob.key, {
        type: "json",
      });

      if (event) events.push(event);
    }
  }

  return events
    .sort((a, b) =>
      b.created_at.localeCompare(a.created_at)
    )
    .slice(0, 500);
}

async function clearAllEvents(store) {
  let deleted = 0;

  for await (const page of store.list({
    prefix: "event-",
    paginate: true,
  })) {
    for (const blob of page.blobs) {
      await store.delete(blob.key);
      deleted++;
    }
  }

  return deleted;
}

exports.handler = async (event) => {
  const method = event.httpMethod || "GET";

  connectLambda(event);

  if (method === "POST") {
    let payload;

    try {
      payload = JSON.parse(event.body || "{}");
    } catch {
      return json(400, { error: "Invalid event" });
    }

    const query = cleanQuery(payload.query);
    const visitorName = cleanVisitorName(payload.name);

    if (
      payload.consent !== true ||
      !query ||
      !visitorName
    ) {
      return json(200, { recorded: false });
    }

    const visitor = visitorIdFromCookie(
      event.headers?.cookie ||
      event.headers?.Cookie
    );

    const userAgent =
      event.headers?.["user-agent"] ||
      event.headers?.["User-Agent"] ||
      "";

    const createdAt = new Date().toISOString();

    const key =
      `event-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`;

    try {
      const store = getStore(STORE_NAME);

      await store.setJSON(key, {
        visitor_id: visitor.value,
        visitor_name: visitorName,
        query,
        created_at: createdAt,
        device: deviceFromUserAgent(userAgent),
        location: getVisitorLocation(event),
        ip_address: getVisitorIp(event),
        consent_version: "2026-12-11",
      });
    } catch (error) {
      console.error(
        "Analytics storage is unavailable",
        error
      );

      return json(503, {
        recorded: false,
        error: "Analytics storage unavailable",
      });
    }

    const headers = {};

    if (visitor.isNew) {
      headers["Set-Cookie"] =
        `ai_king_visitor=${visitor.value}; Path=/; Max-Age=31536000; SameSite=Lax`;
    }

    return json(200, { recorded: true }, headers);
  }

  if (method === "GET") {
    const unauthorized = requireAdmin(event);

    if (unauthorized) return unauthorized;

    let events;

    try {
      const store = getStore(STORE_NAME);
      events = await listEvents(store);
    } catch (error) {
      console.error(
        "Analytics storage is unavailable",
        error
      );

      return json(503, {
        error: "Analytics storage unavailable",
      });
    }

    const cutoff = Date.now() - 24 * 60 * 60 * 1000;

    return json(200, {
      summary: {
        total: events.length,

        unique_visitors: new Set(
          events.map((item) => item.visitor_id)
        ).size,

        last_24_hours: events.filter(
          (item) =>
            Date.parse(item.created_at) >= cutoff
        ).length,
      },

      events,
    });
  }

  if (method === "DELETE") {
    const unauthorized = requireAdmin(event);

    if (unauthorized) return unauthorized;

    try {
      const store = getStore(STORE_NAME);
      const deleted = await clearAllEvents(store);

      return json(200, {
        success: true,
        deleted,
        message: "All search records cleared.",
      });
    } catch (error) {
      console.error(
        "Unable to clear analytics",
        error
      );

      return json(503, {
        error: "Unable to clear analytics storage.",
      });
    }
  }

  return json(
    405,
    { error: "Method not allowed" },
    { Allow: "GET, POST, DELETE" }
  );
};
