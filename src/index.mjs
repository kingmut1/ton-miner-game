
const corsHeaders = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*"
};

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders
  });
}

async function hmac(key, message) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  return new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      cryptoKey,
      new TextEncoder().encode(message)
    )
  );
}

function hex(bytes) {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

async function verifyTelegram(initData, botToken) {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");

  if (!hash) return null;

  params.delete("hash");

  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);

  if (!authDate || now - authDate > 3600 || authDate > now + 30) {
    return null;
  }

  const dataCheck = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secret = await hmac(
    new TextEncoder().encode("WebAppData"),
    botToken
  );

  const calculatedHash = hex(await hmac(secret, dataCheck));

  if (calculatedHash.length !== hash.length) return null;

  let mismatch = 0;
  for (let i = 0; i < hash.length; i++) {
    mismatch |= calculatedHash.charCodeAt(i) ^ hash.toLowerCase().charCodeAt(i);
  }

  if (mismatch !== 0) return null;

  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

function verifyBotSecret(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const expected = "Bearer " + (env.BOT_API_SECRET || "");

  if (!env.BOT_API_SECRET || auth.length !== expected.length) {
    return false;
  }

  let mismatch = 0;

  for (let i = 0; i < auth.length; i++) {
    mismatch |= auth.charCodeAt(i) ^ expected.charCodeAt(i);
  }

  return mismatch === 0;
}

async function handleRequest(request, env) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        ...corsHeaders,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization"
      }
    });
  }

  if (url.pathname === "/api/health") {
    return response({ ok: true, service: "TON MINER API" });
  }

  if (!url.pathname.startsWith("/api/")) {
    return env.ASSETS.fetch(request);
  }

  if (request.method !== "POST") {
    return response({ error: "Method not allowed" }, 405);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return response({ error: "Invalid JSON" }, 400);
  }

  // =====================================
  // TELEGRAM BOT - CENTRAL BALANCE API
  // =====================================

  if (url.pathname.startsWith("/api/bot/")) {

    if (!verifyBotSecret(request, env)) {
      return response({ error: "Unauthorized" }, 401);
    }

    const telegramId = String(body.telegramId || "");

    if (!/^\d+$/.test(telegramId)) {
      return response({ error: "Invalid Telegram ID" }, 400);
    }

    if (url.pathname === "/api/bot/balance") {
      const player = await env.DB.prepare(`
        SELECT telegram_id, balance
        FROM players
        WHERE telegram_id = ?
      `).bind(telegramId).first();

      if (!player) {
        return response({ error: "Player not found" }, 404);
      }

      return response({
        ok: true,
        telegramId: player.telegram_id,
        balance: player.balance
      });
    }

    if (url.pathname === "/api/bot/credit") {
      const amount = Number(body.amount);
      const type = String(body.type || "reward");
      const requestId = String(body.requestId || "");

      if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000) {
        return response({ error: "Invalid reward amount" }, 400);
      }

      if (!["harvest", "referral", "reward"].includes(type)) {
        return response({ error: "Invalid transaction type" }, 400);
      }

      if (!/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)) {
        return response({ error: "Invalid request ID" }, 400);
      }

      const results = await env.DB.batch([
        env.DB.prepare(`
          INSERT OR IGNORE INTO transactions
            (telegram_id, type, amount, request_id)
          SELECT ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM players
            WHERE telegram_id = ?
              AND balance <= 1000000000 - ?
          )
        `).bind(telegramId, type, amount, requestId, telegramId, amount),

        env.DB.prepare(`
          UPDATE players
          SET balance = balance + ?
          WHERE telegram_id = ?
            AND changes() = 1
        `).bind(amount, telegramId)
      ]);

      const existing = await env.DB.prepare(`
        SELECT telegram_id, type, amount
        FROM transactions
        WHERE request_id = ?
      `).bind(requestId).first();

      if (existing) {
        if (
          existing.telegram_id !== telegramId ||
          existing.type !== type ||
          existing.amount !== amount
        ) {
          return response({ error: "Request ID already used" }, 409);
        }

        const player = await env.DB.prepare(`
          SELECT balance FROM players
          WHERE telegram_id = ?
        `).bind(telegramId).first();

        return response({
          ok: true,
          balance: player.balance,
          duplicate: results[0].meta.changes === 0
        });
      }

      return response({
        error: "Player not found or balance limit reached"
      }, 400);
    }

    return response({ error: "Unknown bot API route" }, 404);
  }
  
  const initData = body.initData;
  if (!initData || !env.BOT_TOKEN) {
    return response({ error: "Authentication unavailable" }, 401);
  }

  const user = await verifyTelegram(initData, env.BOT_TOKEN);
  if (!user || !user.id) {
    return response({ error: "Telegram verification failed" }, 401);
  }

  const id = String(user.id);

  await env.DB.prepare(`
    INSERT OR IGNORE INTO players
      (telegram_id, username, first_name)
    VALUES (?, ?, ?)
  `).bind(
    id,
    user.username || null,
    user.first_name || "Miner"
  ).run();

  if (url.pathname === "/api/me") {
    const player = await env.DB.prepare(`
      SELECT telegram_id, username, first_name, balance, streak, last_claim
      FROM players WHERE telegram_id = ?
    `).bind(id).first();

    return response({ ok: true, player });
  }

  if (url.pathname === "/api/mine") {
    const result = await env.DB.prepare(`
      UPDATE players
      SET balance = balance + 1
      WHERE telegram_id = ? AND balance < 1000000000
    `).bind(id).run();

    if (!result.meta.changes) {
      return response({ error: "Mining limit reached" }, 429);
    }

    await env.DB.prepare(`
      INSERT INTO transactions (telegram_id, type, amount)
      VALUES (?, 'mine', 1)
    `).bind(id).run();

    const player = await env.DB.prepare(`
      SELECT balance FROM players WHERE telegram_id = ?
    `).bind(id).first();

    return response({ ok: true, balance: player.balance });
  }

  if (url.pathname === "/api/claim") {
    const today = new Date().toISOString().slice(0, 10);

    const result = await env.DB.prepare(`
      UPDATE players
      SET balance = balance + 100,
          streak = streak + 1,
          last_claim = ?
      WHERE telegram_id = ?
        AND (last_claim IS NULL OR last_claim < ?)
    `).bind(today, id, today).run();

    if (!result.meta.changes) {
      return response({ error: "Already claimed today" }, 409);
    }

    await env.DB.prepare(`
      INSERT INTO transactions (telegram_id, type, amount)
      VALUES (?, 'daily_claim', 100)
    `).bind(id).run();

    const player = await env.DB.prepare(`
      SELECT balance, streak FROM players WHERE telegram_id = ?
    `).bind(id).first();

    return response({ ok: true, player });
  }

  return response({ error: "API route not found" }, 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      console.error("TON MINER API error:", error);
      return response({ error: "Internal server error" }, 500);
    }
  }
};
  
