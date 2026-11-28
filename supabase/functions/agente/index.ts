// Agente do Open Finance: responde perguntas sobre as contas e os gastos do usuário usando Claude.
// Precisa do segredo ANTHROPIC_API_KEY (criado pelo usuário no painel do Supabase).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, apikey, x-client-info", "access-control-allow-methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "content-type": "application/json" } });
const r2 = (n: number) => Math.round(n * 100) / 100;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await admin.auth.getUser(jwt);
    if (!u?.user) return json({ erro: "não autorizado" }, 401);
    const chave = Deno.env.get("ANTHROPIC_API_KEY");
    if (!chave) return json({ erro: "sem_chave" });
    const body = await req.json().catch(() => ({}));
    const pergunta = String(body.pergunta || "").slice(0, 1000);
    if (!pergunta) return json({ erro: "pergunta vazia" }, 400);
    const hist = Array.isArray(body.historico) ? body.historico.slice(-8) : [];

    const uid = u.user.id;
    const { data: L } = await admin.from("lancamentos").select("tipo,descricao,valor,data,categoria,pagamento,extra").eq("user_id", uid).order("data", { ascending: false }).limit(2000);
    const { data: cfg } = await admin.from("docs").select("data").eq("user_id", uid).eq("id", "config").maybeSingle();
    const prefs = cfg?.data?.listas?.prefs || {};
    const saldoIni = Number(prefs.saldoIni) || 0, saldoOutIni = Number(prefs.saldoOutIni) || 0;
    const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
    const itens = (L || []).filter((l: any) => l.data <= hoje);
    const sinal = (l: any) => l.tipo === "in" ? Number(l.valor) : l.tipo === "out" ? -Number(l.valor) : l.tipo === "tr" ? (l.extra?.sentido === "in" ? Number(l.valor) : l.extra?.sentido === "out" ? -Number(l.valor) : 0) : 0;
    const picpay = r2(saldoIni + itens.reduce((s: number, l: any) => s + sinal(l), 0));
    const netTr = itens.filter((l: any) => l.tipo === "tr").reduce((s: number, l: any) => s + sinal(l), 0);
    const outros = r2(saldoOutIni - netTr);
    const meses: Record<string, { entradas: number; saidas: number; porCategoria: Record<string, number> }> = {};
    for (const l of itens) {
      const m = l.data.slice(0, 7);
      meses[m] ||= { entradas: 0, saidas: 0, porCategoria: {} };
      if (l.tipo === "in") meses[m].entradas = r2(meses[m].entradas + Number(l.valor));
      if (l.tipo === "out") { meses[m].saidas = r2(meses[m].saidas + Number(l.valor)); meses[m].porCategoria[l.categoria || "Outros"] = r2((meses[m].porCategoria[l.categoria || "Outros"] || 0) + Number(l.valor)); }
    }
    const recentes = itens.slice(0, 80).map((l: any) => `${l.data} ${l.tipo === "in" ? "+" : l.tipo === "out" ? "-" : "⇄"}${l.valor} ${l.descricao} [${l.categoria || ""}${l.pagamento ? " / " + l.pagamento : ""}]`);
    const contexto = JSON.stringify({ hoje, saldo_picpay: picpay, saldo_outros_bancos: outros, saldo_total: r2(picpay + outros), meses, ultimos_lancamentos: recentes });

    const sistema = `Você é o assistente do Open Finance, um app pessoal de controle de gastos e contas bancárias. Responda sempre em português do Brasil, de forma curta e direta, com valores em reais (R$ 1.234,56). Use SOMENTE os dados abaixo; se a resposta não estiver neles, diga que não tem essa informação. Transferências entre contas do próprio usuário (categoria "Outros bancos") não são gasto nem receita. Não dê recomendação de investimento nem de compra de produtos financeiros; explique números e ajude a organizar o orçamento. Dados do usuário (JSON): ${contexto}`;
    const messages = [...hist.filter((m: any) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string").map((m: any) => ({ role: m.role, content: m.content.slice(0, 2000) })), { role: "user", content: pergunta }];
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": chave, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 700, system: sistema, messages }),
    });
    const j = await r.json();
    if (!r.ok) return json({ erro: "ia", detalhe: String(j?.error?.message || r.status).slice(0, 200) });
    return json({ resposta: (j.content || []).map((c: any) => c.text || "").join("").trim() });
  } catch (e) {
    return json({ erro: String((e as Error).message || e).slice(0, 200) }, 500);
  }
});
