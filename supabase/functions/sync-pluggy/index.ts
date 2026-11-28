// Sincroniza as transações do PicPay (via Pluggy / Open Finance) com o app Controle de gastos.
// - casa cada transação do banco com um lançamento já existente (mesmo valor, ±1 dia) e não duplica;
// - compra no cartão sem lançamento -> cria o lançamento direto;
// - Pix/TED/outros sem lançamento -> vão para a aba Aprovar (docs "pend_bk_*").
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(SB_URL, SRK, { auth: { persistSession: false } });
const TZ = "America/Sao_Paulo";

const fmtD = new Intl.DateTimeFormat("sv-SE", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const fmtH = new Intl.DateTimeFormat("sv-SE", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
const semAc = (s: string) => (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const r2 = (n: number) => Math.round(n * 100) / 100;
const dayNum = (d: string) => Math.round(Date.parse(d + "T00:00:00Z") / 86400000);
const minutos = (h: string) => (h && /^\d\d:\d\d/.test(h) ? +h.slice(0, 2) * 60 + +h.slice(3, 5) : null);

async function pluggy(path: string, key?: string, body?: unknown) {
  const r = await fetch("https://api.pluggy.ai" + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(key ? { "X-API-KEY": key } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error("Pluggy " + r.status + " " + path.split("?")[0] + " " + (await r.text()).slice(0, 200));
  return r.json();
}

function limpaEstab(desc: string) {
  let s = (desc || "").replace(/^PicPay Card D[eé]bito\s*-\s*/i, "").replace(/^PicPay Card Cr[eé]dito\s*-\s*/i, "").trim();
  s = s.replace(/\s+Bra$/i, "").replace(/\s+(Seara|Osasco)$/i, "").replace(/^Mp\s*\*\s*/i, "").trim();
  return s || "Compra no cartão";
}

async function sincroniza(cfg: any, dias: number) {
  const key = (await pluggy("/auth", undefined, { clientId: cfg.client_id, clientSecret: cfg.client_secret })).apiKey;
  const desde = fmtD.format(new Date(Date.now() - dias * 86400000));
  // 1) baixa as transações do banco
  const txs: any[] = [];
  let q = `?accountId=${cfg.account_id}`;
  for (let i = 0; i < 40; i++) {
    const d = await pluggy("/v2/transactions" + q, key);
    const rs = d.results || [];
    txs.push(...rs);
    if (!d.next || !rs.length) break;
    if (rs.every((x: any) => fmtD.format(new Date(x.date)) < desde)) break;
    q = d.next;
  }
  const lista = txs.filter((x) => x.status === "POSTED" && fmtD.format(new Date(x.date)) >= desde);

  // 2) o que já foi processado
  const { data: ja } = await admin.from("banco_tx").select("id").eq("user_id", cfg.user_id);
  const vistos = new Set((ja || []).map((x: any) => x.id));
  const novas = lista.filter((x) => !vistos.has(x.id)).sort((a, b) => a.date.localeCompare(b.date));

  // 3) lançamentos e pendências existentes (candidatos a casar)
  const { data: lanc } = await admin.from("lancamentos").select("*").eq("user_id", cfg.user_id).gte("data", desde);
  const { data: pend } = await admin.from("docs").select("id,data").eq("user_id", cfg.user_id).like("id", "pend_%");
  const usados = new Set<string>();
  (lanc || []).forEach((l: any) => { if (l.extra?.banco_id) usados.add("L" + l.id); });
  const cat = new Map<string, string>(); // última categoria por estabelecimento
  (lanc || []).slice().sort((a: any, b: any) => a.data.localeCompare(b.data)).forEach((l: any) => {
    if (l.tipo === "out" && l.categoria && l.categoria !== "Outros") cat.set(semAc(l.descricao), l.categoria);
  });

  const res = { baixadas: lista.length, novas: novas.length, casadas: 0, criadas_cartao: 0, para_aprovar: 0, casadas_pendencia: 0, criadas: [] as string[], aprovar: [] as string[] };

  for (const t of novas) {
    const dt = new Date(t.date);
    const data = fmtD.format(dt), hora = fmtH.format(dt);
    const valor = r2(Math.abs(t.amount));
    const tipo = t.amount < 0 ? "out" : "in";
    if (!valor) { await admin.from("banco_tx").insert({ user_id: cfg.user_id, id: t.id, raw: t }); continue; }
    const tiposOk = tipo === "out" ? ["out", "tr"] : ["in", "tr"];
    // casa com lançamento existente
    let melhor: any = null, ms = 1e9;
    for (const l of lanc || []) {
      if (usados.has("L" + l.id) || !tiposOk.includes(l.tipo) || semAc(l.descricao) === "ajuste de saldo") continue;
      if (Math.abs(Number(l.valor) - valor) > 0.001) continue;
      const dd = Math.abs(dayNum(l.data) - dayNum(data));
      if (dd > 1) continue;
      const mh = minutos(l.hora), mt = minutos(hora)!;
      const sc = dd * 2000 + (mh === null ? 600 : Math.abs(mh - mt));
      if (sc < ms) { ms = sc; melhor = l; }
    }
    if (melhor) {
      usados.add("L" + melhor.id);
      const extra = { ...(melhor.extra || {}), banco_id: t.id, fontes: Array.from(new Set([...(melhor.extra?.fontes || []), "banco"])) };
      await admin.from("lancamentos").update({ extra }).eq("user_id", cfg.user_id).eq("id", melhor.id);
      await admin.from("banco_tx").insert({ user_id: cfg.user_id, id: t.id, raw: t, lanc_id: melhor.id });
      res.casadas++; continue;
    }
    // casa com pendência na aba Aprovar
    const pm = (pend || []).find((p: any) => !usados.has("P" + p.id) && Math.abs(Number(p.data?.valor) - valor) < 0.001 && Math.abs(dayNum(p.data?.data) - dayNum(data)) <= 1);
    if (pm) {
      usados.add("P" + pm.id);
      await admin.from("banco_tx").insert({ user_id: cfg.user_id, id: t.id, raw: t, lanc_id: pm.id });
      res.casadas_pendencia++; continue;
    }
    const cartao = t.amount < 0 && (t.operationType === "CARTAO" || /^PicPay Card/i.test(t.description || ""));
    const idSan = String(t.id).replace(/[^0-9A-Za-z]/g, "");
    if (cartao) {
      const desc = limpaEstab(t.description);
      const num = Number((dt.getTime() + (parseInt(idSan.slice(0, 6), 16) % 900 + 100) / 1000).toFixed(3));
      const lid = "i_" + String(num).replace(".", "_");
      const row = {
        user_id: cfg.user_id, id: lid, tipo: "out", descricao: desc, valor, data, hora,
        categoria: cat.get(semAc(desc)) || "Outros", pagamento: /cr[eé]dito/i.test(t.description) ? "Cartão de crédito" : "Cartão de débito",
        extra: { id: num, banco_id: t.id, fontes: ["banco"] }, atualizado_em: new Date().toISOString(),
      };
      const { error } = await admin.from("lancamentos").upsert(row);
      if (error) throw error;
      await admin.from("banco_tx").insert({ user_id: cfg.user_id, id: t.id, raw: t, lanc_id: lid });
      res.criadas_cartao++; res.criadas.push(`${data} ${hora} ${desc} ${valor}`); continue;
    }
    // Pix, TED, cobranças... -> Aprovar
    const pd = t.paymentData || {};
    const nome = tipo === "out" ? pd.receiver?.name : pd.payer?.name;
    const desc = nome || (tipo === "out" ? (t.description || "Pix enviado") : (t.description || "Pix recebido"));
    const pag = pd.paymentMethod === "PIX" || /pix/i.test(t.description || "") ? "Pix" : /ted/i.test(t.description || "") ? "Transferência" : "Pix";
    const pid = "pend_bk_" + idSan;
    const dados = { tipo, desc: String(desc).slice(0, 60), valor, data, hora, cat: tipo === "in" ? "Receita" : "Outros", pag, fonte: "banco", raw: `Banco (PicPay): ${t.description}`, pendente: true };
    const { error } = await admin.from("docs").upsert({ user_id: cfg.user_id, id: pid, data: dados, updated_at: new Date().toISOString() });
    if (error) throw error;
    await admin.from("banco_tx").insert({ user_id: cfg.user_id, id: t.id, raw: t, lanc_id: pid });
    res.para_aprovar++; res.aprovar.push(`${data} ${hora} ${tipo} ${desc} ${valor}`);
  }

  // lançamentos do app sem correspondência no banco (possíveis duplicados / ajustes)
  const { data: lanc2 } = await admin.from("lancamentos").select("id,tipo,descricao,valor,data,hora,pagamento,extra").eq("user_id", cfg.user_id).gte("data", desde).order("data");
  const orfaos = (lanc2 || []).filter((l: any) => !l.extra?.banco_id && l.pagamento !== "Dinheiro").map((l: any) => `${l.data} ${l.hora || ""} ${l.tipo} ${l.descricao} ${l.valor} [${l.id}]`);
  return { ...res, sem_correspondencia_no_banco: orfaos };
}

Deno.serve(async (req) => {
  try {
    const { data: cfgs, error } = await admin.rpc("get_banco_cfg");
    if (error) throw error;
    const body = await req.json().catch(() => ({}));
    const dias = Math.min(Number(body.dias) || 7, 90);
    const chave = req.headers.get("x-sync-key");
    let alvo = (cfgs || []).filter((c: any) => chave && chave === c.sync_key);
    if (!alvo.length) {
      const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: u } = await admin.auth.getUser(jwt);
      alvo = (cfgs || []).filter((c: any) => u?.user && c.user_id === u.user.id);
    }
    if (!alvo.length) return new Response(JSON.stringify({ erro: "não autorizado" }), { status: 401, headers: { "content-type": "application/json" } });
    const out = [];
    for (const c of alvo) out.push(await sincroniza(c, dias));
    return new Response(JSON.stringify(out.length === 1 ? out[0] : out), { headers: { "content-type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ erro: String((e as Error).message || e) }), { status: 500, headers: { "content-type": "application/json" } });
  }
});
