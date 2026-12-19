// Conecta o PicPay pelo widget do Pluggy, com o mesmo app (credenciais de banco_cfg) que o servidor usa.
// action "token": devolve um connect token para abrir o widget. Se a conta já tem item_id,
//                 pede o token em modo atualização (itemId), para reautorizar a mesma conexão.
// action "salvar": recebe o itemId que o widget devolveu, acha a conta e grava em banco_cfg.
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
    const ur = await fetch(SB_URL + "/auth/v1/user", { headers: { apikey: SRK, authorization: "Bearer " + jwt } });
    if (!ur.ok) return json({ erro: "não autorizado" }, 401);
    const uid = (await ur.json()).id;
    const h = { apikey: SRK, authorization: "Bearer " + SRK, "content-type": "application/json" };
    const cr = await fetch(SB_URL + "/rest/v1/rpc/get_banco_cfg", { method: "POST", headers: h, body: "{}" });
    const cfg = ((await cr.json()) || []).find((c: any) => c.user_id === uid);
    if (!cfg) return json({ erro: "Configuração do banco não encontrada para esta conta." }, 404);

    const body = await req.json().catch(() => ({}));
    const auth = await pluggy("/auth", undefined, "POST", { clientId: cfg.client_id, clientSecret: cfg.client_secret });
    if (auth.status !== 200) return json({ erro: "Pluggy " + auth.status + " ao autenticar" }, 502);
    const key = JSON.parse(auth.body).apiKey;

    if (body.action === "token") {
      // Modo atualização: se já existe item_id, o token é para esse item (itemId no topo do corpo).
      const itemAtual = String(cfg.item_id || "");
      const reqBody = itemAtual ? { itemId: itemAtual, options: {} } : {};
      const t = await pluggy("/connect_token", key, "POST", reqBody);
      if (t.status !== 200 && t.status !== 201) return json({ erro: "Pluggy " + t.status + " ao criar o token de conexão" }, 502);
      return json({ connectToken: JSON.parse(t.body).accessToken, updateItem: itemAtual || null });
    }

    if (body.action === "salvar") {
      const itemId = String(body.itemId || "");
      if (!/^[0-9a-f-]{36}$/i.test(itemId)) return json({ erro: "id da conexão inválido" }, 400);
      const acc = await pluggy("/accounts?itemId=" + itemId, key);
      if (acc.status !== 200) return json({ erro: "Pluggy " + acc.status + " ao buscar a conta" }, 502);
      const lista = JSON.parse(acc.body).results || [];
      const cont = lista.find((a: any) => a.type === "BANK") || lista[0];
      if (!cont) return json({ erro: "Nenhuma conta encontrada nessa conexão." }, 404);
      const up = await fetch(SB_URL + "/rest/v1/banco_cfg?user_id=eq." + uid, { method: "PATCH", headers: { ...h, prefer: "return=representation" }, body: JSON.stringify({ item_id: itemId, account_id: cont.id }) });
      if (!up.ok) return json({ erro: "Não consegui gravar a conexão (" + up.status + ")." }, 500);
      return json({ ok: true, item_id: itemId, account_id: cont.id, saldo: cont.balance ?? null });
    }
    return json({ erro: "ação desconhecida" }, 400);
  } catch (e) {
    return json({ erro: String((e as Error).message || e).slice(0, 200) }, 500);
  }
});
