// /api/scrape-ah.js
// Haalt actuele Albert Heijn bonussen op via AH's publieke (login-vrije) GraphQL
// endpoint en zet ze in de Supabase-tabel "ah_promos".
//
// Wordt periodiek aangeroepen door een GitHub Actions cron (zie
// .github/workflows/scrape-ah.yml), omdat Vercel's gratis cron maar 1x/dag mag.
//
// Vereiste environment variables (instellen in Vercel project settings):
//   SUPABASE_URL                jouw Supabase project URL
//   SUPABASE_SERVICE_ROLE_KEY   de service_role key (Supabase dashboard > Settings > API)
//   CRON_SECRET                 een zelfgekozen geheime string

const GQL_QUERY = `
query FetchBonusPromotions($periodStart: String, $periodEnd: String) {
  bonusPromotions(
    filterSet: WEB_BONUS_PAGE
    input: {
      periodStart: $periodStart
      periodEnd: $periodEnd
      filterUnavailableProducts: false
      forcePromotionVisibility: true
    }
  ) {
    id
    title
    promotionType
    price { now { amount } was { amount } }
    product { title category }
  }
}`;

function isoDate(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

module.exports = async (req, res) => {
  const secret = req.query.secret || req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || secret !== process.env.CRON_SECRET) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !SERVICE_KEY) {
    res.status(500).json({ error: "missing_supabase_env" });
    return;
  }

  try {
    const ahRes = await fetch("https://www.ah.nl/gql", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        Accept: "*/*",
        Origin: "https://www.ah.nl",
        Referer: "https://www.ah.nl/bonus",
      },
      body: JSON.stringify({
        query: GQL_QUERY,
        variables: { periodStart: isoDate(0), periodEnd: isoDate(7) },
      }),
    });

    if (!ahRes.ok) {
      const text = await ahRes.text();
      // AH kan bot-verkeer blokkeren (403). Geef dat duidelijk terug i.p.v. te crashen.
      res.status(502).json({
        error: "ah_fetch_failed",
        status: ahRes.status,
                body: text.slice(0, 800),
      });
      return;
    }

    const json = await ahRes.json();
    const promos = json?.data?.bonusPromotions;

    if (!Array.isArray(promos)) {
      res.status(200).json({ ok: true, count: 0, note: "geen promos in response", raw: json });
      return;
    }

    const rows = promos
      .filter((p) => p && p.id)
      .map((p) => ({
        id: String(p.id),
        title: p.title || p.product?.title || "Onbekend",
        category: p.product?.category || null,
        price_now: p.price?.now?.amount ?? null,
        price_was: p.price?.was?.amount ?? null,
        promotion_type: p.promotionType || null,
        scraped_at: new Date().toISOString(),
      }));

    const headers = {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
    };

    const delRes = await fetch(`${SUPABASE_URL}/rest/v1/ah_promos?id=not.is.null`, {
      method: "DELETE",
      headers: { ...headers, Prefer: "return=minimal" },
    });
    if (!delRes.ok) {
      const t = await delRes.text();
      throw new Error(`supabase delete failed: ${delRes.status} ${t}`);
    }

    if (rows.length) {
      const insRes = await fetch(`${SUPABASE_URL}/rest/v1/ah_promos`, {
        method: "POST",
        headers: { ...headers, Prefer: "return=minimal,resolution=merge-duplicates" },
        body: JSON.stringify(rows),
      });
      if (!insRes.ok) {
        const t = await insRes.text();
        throw new Error(`supabase insert failed: ${insRes.status} ${t}`);
      }
    }

    res.status(200).json({ ok: true, count: rows.length });
  } catch (err) {
    res.status(500).json({ error: String(err && err.message ? err.message : err) });
  }
};

