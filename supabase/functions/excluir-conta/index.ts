// LGPD art. 18: exclui a conta do usuario logado e TODOS os dados dele.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, apikey, x-client-info", "access-control-allow-methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "content-type": "application/json" } });
const TABELAS = ["lancamentos", "docs", "banco_tx", "banco_cfg", "ingest_tokens", "backup_docs_lancamentos", "backup_lancamentos_pre_banco", "backup_reset_docs", "backup_reset_lancamentos"];
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await admin.auth.getUser(jwt);
    if (!u?.user) return json({ erro: "nao autorizado" }, 401);
    const body = await req.json().catch(() => ({}));
    if (body.confirmar !== "EXCLUIR") return json({ erro: "confirmacao ausente" }, 400);
    const uid = u.user.id;
    for (const t of TABELAS) {
      const { error } = await admin.from(t).delete().eq("user_id", uid);
      if (error) return json({ erro: "falha ao apagar " + t, detalhe: error.message }, 500);
    }
    const { error: e2 } = await admin.auth.admin.deleteUser(uid);
    if (e2) return json({ erro: "falha ao apagar a conta", detalhe: e2.message }, 500);
    return json({ ok: true });
  } catch (e) {
    return json({ erro: String((e as Error).message || e) }, 500);
  }
});
