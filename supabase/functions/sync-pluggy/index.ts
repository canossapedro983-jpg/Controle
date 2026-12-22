// Sincroniza as transações do PicPay (via Pluggy / Open Finance) com o app Controle de gastos.
// - casa cada transação do banco com um lançamento já existente (mesmo valor, ±1 dia) e não duplica;
// - compra no cartão sem lançamento -> cria o lançamento direto;
// - Pix/TED/outros sem lançamento -> também viram lançamento direto (sem aba de confirmação).
// - não cria cópia se já existe um lançamento igual (mesma descrição, valor, data e hora), mesmo que
//   venha de outra conexão do Pluggy (reconexão gera IDs novos para as mesmas transações).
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

// O PostgREST devolve no máximo 1000 linhas por consulta. Sem paginar, a lista de transações já
// importadas ficava incompleta e a mesma compra podia ser lançada duas vezes.
async function tudo(consulta: () => any): Promise<any[]> {
  const rows: any[] = [];
  for (let k = 0; ; k += 1000) {
    const { data, error } = await consulta().range(k, k + 999);
    if (error) throw new Error("Supabase: " + error.message);
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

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

async function sincroniza(cfg: any, dias: number, desdeFixo?: string) {
  const key = (await pluggy("/auth", undefined, { clientId: cfg.client_id, clientSecret: cfg.client_secret })).apiKey;
  // a conta precisa existir no Pluggy; senão o banco foi reconectado e o app ficou apontando para a conta antiga
  let ac: any = null;
  try { ac = await pluggy("/accounts/" + cfg.account_id, key); }
  catch (e) {
    if (/Pluggy 404/.test(String((e as Error).message))) throw new Error("Conexão do banco não encontrada no Pluggy. Reconecte o PicPay no Meu Pluggy e autorize o app.");
  }
  const desde = desdeFixo && /^\d{4}-\d\d-\d\d$/.test(desdeFixo) ? desdeFixo : fmtD.format(new Date(Date.now() - dias * 86400000));
  // 1) baixa as transações do banco
  const txs: any[] = [];
  let q = `?accountId=${cfg.account_id}`;
  for (let i = 0; i < 80; i++) {
    const d = await pluggy("/v2/transactions" + q, key);
    const rs = d.results || [];
    txs.push(...rs);
    if (!d.next || !rs.length) break;
    if (rs.every((x: any) => fmtD.format(new Date(x.date)) < desde)) break;
    q = d.next;
  }
  const lista = txs.filter((x) => x.status === "POSTED" && fmtD.format(new Date(x.date)) >= desde);

  // 2) o que já foi processado
  const ja = await tudo(() => admin.from("banco_tx").select("id").eq("user_id", cfg.user_id).order("id"));
  const vistos = new Set(ja.map((x: any) => x.id));
  const novas = lista.filter((x) => !vistos.has(x.id)).sort((a, b) => a.date.localeCompare(b.date));

  // 3) lançamentos e pendências existentes (candidatos a casar)
  const lanc = await tudo(() => admin.from("lancamentos").select("*").eq("user_id", cfg.user_id).gte("data", desde).order("id"));
  const { data: pend } = await admin.from("docs").select("id,data").eq("user_id", cfg.user_id).like("id", "pend_%");
  const usados = new Set<string>();
  lanc.forEach((l: any) => { if (l.extra?.banco_id) usados.add("L" + l.id); });
  const cat = new Map<string, string>(); // última categoria por estabelecimento
  const hist = await tudo(() => admin.from("backup_reset_lancamentos").select("tipo,descricao,categoria,data").eq("user_id", cfg.user_id).order("id"));
  [...hist, ...lanc].slice().sort((a: any, b: any) => a.data.localeCompare(b.data)).forEach((l: any) => {
    if (l.tipo === "out" && l.categoria && l.categoria !== "Outros") cat.set(semAc(l.descricao), l.categoria);
  });

  // já existe um lançamento igual (mesmo tipo, descrição, valor, data e hora)? então não cria cópia
  const jaTem = (row: any) => (lanc || []).find((l: any) =>
    l.tipo === row.tipo && semAc(l.descricao) === semAc(row.descricao) &&
    Math.abs(Number(l.valor) - Number(row.valor)) < 0.001 && l.data === row.data && l.hora === row.hora);

  const cpfs: Record<string, number> = {};
  txs.forEach((x: any) => { if (x.amount < 0 && x.paymentData?.paymentMethod === "PIX") { const c = (x.paymentData?.payer?.documentNumber?.value || "").replace(/\D/g, ""); if (c) cpfs[c] = (cpfs[c] || 0) + 1; } });
  const meuCpf = Object.entries(cpfs).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
  const res = { baixadas: lista.length, novas: novas.length, casadas: 0, criadas_cartao: 0, outros_diretos: 0, casadas_pendencia: 0, criadas: [] as string[], outros: [] as string[] };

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
      const extra = { ...(melhor.extra || {}), banco_id: t.id, fontes: Array.from(new Set([...(melhor.extra?.fontes || []), "banco"])), ...(melhor.tipo === "tr" ? { sentido: tipo } : {}) };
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
      const dupl: any = jaTem(row);
      if (dupl) {
        await admin.from("banco_tx").insert({ user_id: cfg.user_id, id: t.id, raw: t, lanc_id: dupl.id });
        res.casadas++; continue;
      }
      const { error } = await admin.from("lancamentos").upsert(row);
      if (error) throw error;
      (lanc as any[] | null)?.push(row);
      await admin.from("banco_tx").insert({ user_id: cfg.user_id, id: t.id, raw: t, lanc_id: lid });
      res.criadas_cartao++; res.criadas.push(`${data} ${hora} ${desc} ${valor}`); continue;
    }
    // Pix, TED, cobranças... -> lançamento direto
    const pd = t.paymentData || {};
    const outro = tipo === "out" ? pd.receiver : pd.payer;
    const docOutro = (outro?.documentNumber?.value || "").replace(/\D/g, "");
    let nome = String(outro?.name || "").trim();
    if (/MERCADO PAGO/i.test(nome)) nome = "PIX Marketplace";
    const proprio = (meuCpf && docOutro === meuCpf) || /CANOSSA ANGONESE/i.test(nome) || /PICPAY INSTITUICAO/i.test(nome) || /TED Picpay/i.test(t.description || "");
    const desc = (nome || t.description || (tipo === "out" ? "Pix enviado" : "Pix recebido")).slice(0, 60);
    const pag = pd.paymentMethod === "TED" || /ted/i.test(t.description || "") ? "Transferência" : "Pix";
    const tp = proprio ? "tr" : tipo;
    const num = Number((dt.getTime() + (parseInt(idSan.slice(0, 6), 16) % 900 + 100) / 1000).toFixed(3));
    const lid = "i_" + String(num).replace(".", "_");
    const row = {
      user_id: cfg.user_id, id: lid, tipo: tp, descricao: desc, valor, data, hora,
      categoria: tp === "in" ? "Receita" : tp === "tr" ? "Outros bancos" : (cat.get(semAc(desc)) || "Outros"), pagamento: pag,
      extra: { id: num, banco_id: t.id, fontes: ["banco"], ...(tp === "tr" ? { sentido: tipo } : {}) }, atualizado_em: new Date().toISOString(),
    };
    const duplP: any = jaTem(row);
    if (duplP) {
      await admin.from("banco_tx").insert({ user_id: cfg.user_id, id: t.id, raw: t, lanc_id: duplP.id });
      res.casadas++; continue;
    }
    const { error } = await admin.from("lancamentos").upsert(row);
    if (error) throw error;
    (lanc as any[] | null)?.push(row);
    await admin.from("banco_tx").insert({ user_id: cfg.user_id, id: t.id, raw: t, lanc_id: lid });
    res.outros_diretos++; res.outros.push(`${data} ${hora} ${tp} ${desc} ${valor}`);
  }

  // lançamentos do app sem correspondência no banco (possíveis duplicados / ajustes)
  const { data: lanc2 } = await admin.from("lancamentos").select("id,tipo,descricao,valor,data,hora,pagamento,extra").eq("user_id", cfg.user_id).gte("data", desde).order("data");
  const orfaos = (lanc2 || []).filter((l: any) => !l.extra?.banco_id && l.pagamento !== "Dinheiro").map((l: any) => `${l.data} ${l.hora || ""} ${l.tipo} ${l.descricao} ${l.valor} [${l.id}]`);
  // saldo que o banco informa e quando o banco foi atualizado (só leitura, sem travar o sync)
  let saldo_banco: number | null = null, banco_em: string | null = null;
  try {
    if (ac && typeof ac.balance === "number") saldo_banco = ac.balance;
    if (ac?.itemId) { const it = await pluggy("/items/" + ac.itemId, key); banco_em = it.lastUpdatedAt || it.updatedAt || null; }
  } catch (_) { /* segue sem a hora */ }
  return { ...res, saldo_banco, banco_em, sem_correspondencia_no_banco: orfaos };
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
    for (const c of alvo) {
      try {
        const r = await sincroniza(c, dias, body.desde);
        await admin.from("docs").upsert({ user_id: c.user_id, id: "banco_status", data: { ok: true, em: new Date().toISOString(), novas: r.novas, saldo_banco: r.saldo_banco, banco_em: r.banco_em }, updated_at: new Date().toISOString() });
        out.push(r);
      } catch (e) {
        await admin.from("docs").upsert({ user_id: c.user_id, id: "banco_status", data: { ok: false, em: new Date().toISOString(), erro: String((e as Error).message || e).slice(0, 200) }, updated_at: new Date().toISOString() });
        throw e;
      }
    }
    return new Response(JSON.stringify(out.length === 1 ? out[0] : out), { headers: { "content-type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ erro: String((e as Error).message || e) }), { status: 500, headers: { "content-type": "application/json" } });
  }
});
