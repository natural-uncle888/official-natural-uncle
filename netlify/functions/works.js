// 修改日期：2026-12-15
// 修改重點：
// - 案例照片輪替改為最近 2 個日曆月：以最新可見照片上傳日期為基準往前推
//   2 個月，池內隨機抽 3 張；不足 3 張時改用最新 3 張補滿（?months= 可調 1-12）
// - 只允許 GET；folder 白名單（僅 collages 樹），擋搜尋表達式注入
// - perPage / max_results 參數夾上限；錯誤不回傳 Cloudinary 原文
// - 成功回應加 10 分鐘 CDN 快取；public_id 路徑段做 URL 編碼
// - collages/900211 仍從整個 collages 抽，與舊版一致

const JSON_HEADERS = { "Content-Type": "application/json" };

function clampInt(raw, fallback, min, max) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Subtract calendar months in UTC, clamping the day so e.g.
// Jan 31 minus 2 months lands on Nov 30, not Dec 1.
function subtractMonthsUTC(date, months) {
  const d = new Date(date.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}

export async function handler(event) {
  if (event.httpMethod && event.httpMethod !== "GET") {
    return {
      statusCode: 405,
      headers: { ...JSON_HEADERS, Allow: "GET" },
      body: JSON.stringify({ error: "Method not allowed" }),
    };
  }

  try {
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    const key = process.env.CLOUDINARY_API_KEY;
    const secret = process.env.CLOUDINARY_API_SECRET;

    if (!cloud || !key || !secret) {
      console.error("works: Cloudinary env missing");
      return {
        statusCode: 500,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: "Server configuration error" }),
      };
    }

    const params = new URLSearchParams(event.queryStringParameters || {});
    const folder = params.get("folder") || "collages";
    if (!/^collages(\/[A-Za-z0-9_-]+)?$/.test(folder)) {
      return {
        statusCode: 400,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: "Invalid folder" }),
      };
    }
    const perPage = clampInt(params.get("perPage"), 3, 1, 12);
    const maxResults = clampInt(params.get("max_results"), 300, 1, 300);
    const months = clampInt(params.get("months"), 2, 1, 12);

    const url = `https://api.cloudinary.com/v1_1/${cloud}/resources/search`;
    const body = {
      expression: 'resource_type:image AND folder:"collages/*"',
      sort_by: [{ uploaded_at: "desc" }],
      max_results: maxResults,
      with_field: ["context", "metadata", "tags"],
    };

    const auth = Buffer.from(`${key}:${secret}`).toString("base64");
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      console.error("works: Cloudinary error", res.status);
      return {
        statusCode: 502,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: "Upstream error" }),
      };
    }

    const data = await res.json();
    let items = (data.resources || []).map((r) => {
      let folderVal = r.folder && String(r.folder).trim() ? r.folder : "";
      if (!folderVal && r.public_id && r.public_id.includes("/")) {
        const parts = r.public_id.split("/");
        folderVal = parts.slice(0, parts.length - 1).join("/");
      }
      let rawVisible = undefined;
      try {
        if (r.context && r.context.custom && Object.prototype.hasOwnProperty.call(r.context.custom, "visible")) {
          rawVisible = r.context.custom.visible;
        } else if (r.context && Object.prototype.hasOwnProperty.call(r.context, "visible")) {
          rawVisible = r.context.visible;
        } else if (r.metadata && Object.prototype.hasOwnProperty.call(r.metadata, "visible")) {
          rawVisible = r.metadata.visible;
        }
      } catch (_) {}
      const normFalse = (v) =>
        v === false || v === 0 || v === "0" || v === "false" || v === "False" || v === "FALSE";
      const visible = !normFalse(rawVisible);
      const encodedId = String(r.public_id).split("/").map(encodeURIComponent).join("/");
      return {
        id: r.public_id,
        visible,
        thumb: `https://res.cloudinary.com/${cloud}/image/upload/f_auto,q_auto,w_480/${encodedId}.${r.format}`,
        full: `https://res.cloudinary.com/${cloud}/image/upload/f_auto,q_auto,w_1600/${encodedId}.${r.format}`,
        uploaded_at: r.created_at,
        tags: r.tags || [],
        folder: folderVal,
      };
    });

    items = items.filter((it) => it.visible !== false);
    const timeOf = (it) => {
      const ts = new Date(it.uploaded_at).getTime();
      return Number.isFinite(ts) ? ts : -Infinity;
    };
    items.sort((a, b) => timeOf(b) - timeOf(a));

    // Rotation pool: newest visible photo's date minus `months` calendar
    // months, up to that newest date. Anchoring at the newest photo
    // (instead of today) keeps the homepage filled even if no new case
    // photos were uploaded recently.
    let pool = [];
    let windowFrom = null;
    let windowTo = null;
    const newestTs = items.length ? timeOf(items[0]) : -Infinity;
    if (Number.isFinite(newestTs)) {
      windowTo = new Date(newestTs);
      windowFrom = subtractMonthsUTC(windowTo, months);
      pool = items.filter((it) => {
        const ts = timeOf(it);
        return ts >= windowFrom.getTime() && ts <= newestTs;
      });
    }
    // Not enough recent photos to fill the row: use the newest overall.
    if (pool.length < perPage) {
      pool = items.slice(0, perPage);
    }

    const shuffled = [...pool];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const sampled = shuffled.slice(0, perPage);

    return {
      statusCode: 200,
      headers: {
        ...JSON_HEADERS,
        "Cache-Control": "public, max-age=600",
        "Netlify-CDN-Cache-Control": "public, s-maxage=600, stale-while-revalidate=60",
      },
      body: JSON.stringify({
        items: sampled,
        next: data.next_cursor || null,
        window: {
          months,
          from: windowFrom ? windowFrom.toISOString() : null,
          to: windowTo ? windowTo.toISOString() : null,
          pool_size: pool.length,
        },
      }),
    };
  } catch (e) {
    console.error("works:", e);
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: "Internal error" }),
    };
  }
}
