// Fin com IA (Google Gemini): responde perguntas livres sobre as contas do usuário.
// Só recebe totais (saldos, meses, categorias): nenhum nome de loja ou de pessoa sai do servidor.
// Precisa do segredo GEMINI_API_KEY (criado pelo usuário no painel do Supabase).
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
    const chave = Deno.env.get("GEMINI_API_KEY");
    if (!chave) return json({ erro: "sem_chave" });
    const body = await req.json().catch(() => ({}));
    const pergunta = String(body.pergunta || "").slice(0, 600);
    if (!pergunta) return json({ erro: "pergunta vazia" }, 400);
    const hist = Array.isArray(body.historico) ? body.historico.slice(-6) : [];

    const uid = u.user.id;
    const { data: L } = await admin.from("lancamentos").select("tipo,valor,data,categoria,pagamento,extra").eq("user_id", uid).order("data", { ascending: false }).limit(3000);
    const { data: cfg } = await admin.from("docs").select("data").eq("user_id", uid).eq("id", "config").maybeSingle();
    const prefs = cfg?.data?.listas?.prefs || {};
    const saldoIni = Number(prefs.saldoIni) || 0, saldoOutIni = Number(prefs.saldoOutIni) || 0;
    const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
    const itens = (L || []).filter((l: any) => l.data <= hoje);
    const sinal = (l: any) => l.tipo === "in" ? Number(l.valor) : l.tipo === "out" ? -Number(l.valor) : l.tipo === "tr" ? (l.extra?.sentido === "in" ? Number(l.valor) : l.extra?.sentido === "out" ? -Number(l.valor) : 0) : 0;
    const picpay = r2(saldoIni + itens.reduce((s: number, l: any) => s + sinal(l), 0));
    const netTr = itens.filter((l: any) => l.tipo === "tr").reduce((s: number, l: any) => s + sinal(l), 0);
    const outros = r2(saldoOutIni - netTr);
    const meses: Record<string, any> = {};
    for (const l of itens) {
      const m = l.data.slice(0, 7);
      meses[m] ||= { entradas: 0, saidas: 0, saidas_por_categoria: {}, saidas_por_pagamento: {} };
      if (l.tipo === "in") meses[m].entradas = r2(meses[m].entradas + Number(l.valor));
      if (l.tipo === "out") {
        const c = l.categoria || "Outros", p = l.pagamento || "Outros";
        meses[m].saidas = r2(meses[m].saidas + Number(l.valor));
        meses[m].saidas_por_categoria[c] = r2((meses[m].saidas_por_categoria[c] || 0) + Number(l.valor));
        meses[m].saidas_por_pagamento[p] = r2((meses[m].saidas_por_pagamento[p] || 0) + Number(l.valor));
      }
    }
    const [ano, mes, dia] = hoje.split("-").map(Number);
    const diasMes = new Date(ano, mes, 0).getDate();
    const mAtual = meses[hoje.slice(0, 7)] || { entradas: 0, saidas: 0 };
    const ant = Object.keys(meses).filter((m) => m < hoje.slice(0, 7)).sort().slice(-3);
    const med = (k: string) => ant.length ? r2(ant.reduce((t, m) => t + meses[m][k], 0) / ant.length) : null;
    const planejamento = { meses_usados_na_media: ant, media_mensal_entradas: med("entradas"), media_mensal_saidas: med("saidas"), dias_restantes_no_mes: diasMes - dia, media_saida_por_dia_no_mes: r2(mAtual.saidas / Math.max(dia, 1)), projecao_saidas_ate_fim_do_mes: r2((mAtual.saidas / Math.max(dia, 1)) * diasMes) };
    const contexto = JSON.stringify({ hoje, saldo_picpay: picpay, saldo_outros_bancos: outros, saldo_total: r2(picpay + outros), planejamento, meses });
    const sistema = `Você é o Fin, assistente do app Open Finance (controle de gastos e contas). Responda em português do Brasil, de forma curta, simpática e direta, com valores em reais (R$ 1.234,56). Use SOMENTE os dados abaixo e não invente números. Para perguntas de planejamento (por exemplo \"dá para viajar?\", \"posso gastar X?\"), não se limite a dizer que não tem a informação: calcule com os dados (saldo atual, o que ainda deve sair até o fim do mês pela projeção, média diária) e diga quanto sobra de folga; se faltar o custo da viagem ou da compra, pergunte o valor e diga até quanto cabe sem ficar no vermelho. Se faltarem poucos dias para acabar o mês (cerca de 7 ou menos) ou a folga for pequena, recomende esperar o mês que vem para ter mais tempo e planejar melhor: sugira juntar um valor por semana, com base na média mensal de entradas e saídas, e diga quanto dá para guardar por mês sem apertar. Só diga que não tem a informação quando for algo que os dados realmente não permitem calcular. Transferências entre contas do próprio usuário não são gasto nem receita. Não recomende investimentos nem produtos financeiros; ajude a entender números e organizar o orçamento. Dados (JSON): ${contexto}`;
    const contents = [
      ...hist.filter((m: any) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string").map((m: any) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content.slice(0, 1500) }] })),
      { role: "user", parts: [{ text: pergunta }] },
    ];
    const corpo = JSON.stringify({ systemInstruction: { parts: [{ text: sistema }] }, contents, generationConfig: { maxOutputTokens: 1500, temperature: 0.3 } });
    let j: any = null, ultimoErro = "";
    for (const modelo of ["gemini-3.5-flash-lite", "gemini-3.6-flash"]) {
      const t0 = Date.now();
      let r: Response, x: any;
      try {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
          method: "POST",
          signal: AbortSignal.timeout(12000),
          headers: { "content-type": "application/json", "x-goog-api-key": chave },
          body: corpo,
        });
        x = await r.json();
      } catch (e) {
        ultimoErro = (e as Error).name === "TimeoutError" ? "o Gemini demorou demais para responder" : String((e as Error).message || e).slice(0, 200);
        console.log("gemini falhou", modelo, ultimoErro);
        continue;
      }
      console.log("gemini", modelo, r.status, Date.now() - t0, "ms");
      if (r.ok) { j = x; break; }
      ultimoErro = String(x?.error?.message || r.status).slice(0, 200);
      console.log("gemini erro", modelo, JSON.stringify(x).slice(0, 300));
    }
    if (!j) return json({ erro: "ia", detalhe: ultimoErro });
    const texto = (j.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("").trim();
    return json({ resposta: texto || "Não consegui responder agora." });
  } catch (e) {
    console.log("agente erro", String(e));
    return json({ erro: "ia", detalhe: String((e as Error).name === "TimeoutError" ? "o Gemini demorou demais para responder" : (e as Error).message || e).slice(0, 200) });
  }
});
