// Ponte com CORS para o botao "Sincronizar agora": repassa o login do usuario para sync-pluggy (tenta de novo em erro 5xx da Pluggy).
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, apikey, x-client-info", "access-control-allow-methods": "POST, OPTIONS" };
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const auth = req.headers.get("authorization") || "";
  if (!auth) return new Response(JSON.stringify({ erro: "nao autorizado" }), { status: 401, headers: { ...CORS, "content-type": "application/json" } });
  const body = await req.text();
  let r: Response | null = null, t = "";
  for (let i = 0; i < 3; i++) {
    r = await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/sync-pluggy", { method: "POST", headers: { "content-type": "application/json", authorization: auth, apikey: req.headers.get("apikey") || "" }, body: body || "{}" });
    t = await r.text();
    if (r.status === 200 || r.status === 401 || !/Pluggy 5\d\d/.test(t)) break;
    await new Promise((x) => setTimeout(x, 2000));
  }
  return new Response(t, { status: r!.status, headers: { ...CORS, "content-type": "application/json" } });
});
