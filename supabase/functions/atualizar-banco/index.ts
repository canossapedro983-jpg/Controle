// Pede ao Pluggy para atualizar a conexão do PicPay (sem abrir página) e espera o resultado.
// Chamada pelo botão de setas do app, antes de sincronizar. Usa as credenciais de banco_cfg no servidor.
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, apikey, x-client-info", "access-control-allow-methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "content-type": "application/json" } });

async function pluggy(path: string, key?: string, method = "GET", body?: unknown) {
  const r = await fetch("https://api.pluggy.ai" + path, {
    method,
    headers: { "content-type": "application/json", ...(key ? { "X-API-KEY": key } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.text() };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const SB_URL = Deno.env.get("SUPABASE_URL")!;
    const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!jwt) return json({ erro: "não autorizado" }, 401);
    const h = { apikey: SRK, authorization: "Bearer " + SRK, "content-type": "application/json" };
    const ur = await fetch(SB_URL + "/auth/v1/user", { headers: { apikey: SRK, authorization: "Bearer " + jwt } });
    if (!ur.ok) return json({ erro: "não autorizado" }, 401);
    const uid = (await ur.json()).id;
    const cr = await fetch(SB_URL + "/rest/v1/rpc/get_banco_cfg", { method: "POST", headers: h, body: "{}" });
    const cfg = ((await cr.json()) || []).find((c: any) => c.user_id === uid);
    if (!cfg) return json({ erro: "Conexão do banco não encontrada no Pluggy. Reconecte o PicPay no Meu Pluggy e autorize o app." }, 404);

    const auth = await pluggy("/auth", undefined, "POST", { clientId: cfg.client_id, clientSecret: cfg.client_secret });
    if (auth.status !== 200) return json({ erro: "Pluggy " + auth.status + " ao autenticar" }, 502);
    const key = JSON.parse(auth.body).apiKey;

    // Pede a atualização. 409 = ainda não pode atualizar de novo (intervalo mínimo): segue com o que já tem.
    const up = await pluggy("/items/" + cfg.item_id, key, "PATCH", {});
    if (up.status === 404) return json({ erro: "Conexão do banco não encontrada no Pluggy. Reconecte o PicPay no Meu Pluggy e autorize o app." }, 404);
    if (up.status !== 200 && up.status !== 409) return json({ erro: "Pluggy " + up.status + " ao atualizar o banco" }, 502);
    if (up.status === 409) return json({ atualizado: false, motivo: "Pluggy só aceita nova atualização depois de um intervalo mínimo." });

    // Espera o Pluggy terminar (até ~50 s).
    let st: any = null;
    for (let i = 0; i < 17; i++) {
      await new Promise((x) => setTimeout(x, 3000));
      const g = await pluggy("/items/" + cfg.item_id, key);
      if (g.status !== 200) continue;
      st = JSON.parse(g.body);
      if (st.status === "UPDATED" || st.status === "LOGIN_ERROR" || st.status === "OUTDATED" || st.status === "WAITING_USER_INPUT") break;
    }
    return json({ atualizado: st?.status === "UPDATED", status: st?.status || "desconhecido", executionStatus: st?.executionStatus || null, lastUpdatedAt: st?.lastUpdatedAt || null });
  } catch (e) {
    return json({ erro: String((e as Error).message || e).slice(0, 200) }, 500);
  }
});
