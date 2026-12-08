// Grupo VIP Water Turismo (08/12/2026) — link da bio do Instagram.
// A pessoa escolhe o grupo (Goiânia e região / Marabá, Carajás e Palmas / Viagens internacionais), informa nome e WhatsApp
// e só então recebe o link do grupo. O contato vai para o Kommo com a etiqueta do grupo (contato existente pelo telefone
// ganha a etiqueta; senão, contato novo). Se o Kommo falhar, a inscrição fica guardada e o link é entregue mesmo assim.
// Os links e etiquetas ficam na tabela grupos_vip. Chamadas ao Kommo pelo semáforo/disjuntor compartilhado.
// (08/12/2026) Cada inscrição também cria um lead no funil VENDAS 2, etapa "grupo de ofertas", com o canal de aquisição
// Instagram (orgânico) e a etiqueta do grupo, ligado ao contato. Quem já tem lead criado por inscrição anterior não ganha outro.

const ORIGENS = ["https://waterturismo.com.br", "https://www.waterturismo.com.br", "https://waterturismo.github.io"];
const BANCO = () => ({ url: Deno.env.get("SUPABASE_URL")!, chave: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")! });
const dig = (s: unknown) => String(s ?? "").replace(/\D/g, "");

function cors(origem: string | null) {
  return { "Access-Control-Allow-Origin": origem && ORIGENS.includes(origem) ? origem : ORIGENS[0], "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type", "Vary": "Origin" };
}
const json = (c: unknown, s: number, h: Record<string, string>) => new Response(JSON.stringify(c), { status: s, headers: { ...h, "Content-Type": "application/json" } });

async function banco<T>(caminho: string, init: RequestInit = {}): Promise<T> {
  const { url, chave } = BANCO();
  const r = await fetch(`${url}/rest/v1/${caminho}`, { ...init, signal: AbortSignal.timeout(6000),
    headers: { apikey: chave, Authorization: `Bearer ${chave}`, "Content-Type": "application/json", Prefer: "return=representation", ...(init.headers ?? {}) } });
  if (!r.ok) throw new Error(`banco ${r.status}`);
  return (await r.json().catch(() => null)) as T;
}
async function rpc(nome: string, corpo: unknown) {
  return banco<unknown>(`rpc/${nome}`, { method: "POST", body: JSON.stringify(corpo) }).catch(() => null);
}
async function kommo<T>(caminho: string, init: RequestInit = {}): Promise<T | null> {
  const token = Deno.env.get("KOMMO_TOKEN");
  if (!token) throw new Error("KOMMO_TOKEN");
  const ms = Number(await rpc("kommo_reservar", {})) || 0;
  if (ms < 0) throw new Error("Kommo em pausa");
  if (ms > 0) await new Promise((ok) => setTimeout(ok, ms));
  const r = await fetch(`https://waterturismo.kommo.com/api/v4${caminho}`, { ...init, signal: AbortSignal.timeout(8000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
  if (r.status === 429 || r.status === 403) await rpc("kommo_registrar_falha", { p_status: r.status, p_origem: "grupos-vip" });
  if (r.status === 204) return null;
  if (!r.ok) throw new Error(`Kommo ${r.status}`);
  return (await r.json()) as T;
}
function chaveTel(t: string) {
  let d = dig(t);
  if (d.length >= 12 && d.startsWith("55")) d = d.slice(2);
  if (d.length === 11 && d[2] === "9") d = d.slice(0, 2) + d.slice(3);
  return d.length === 10 ? d : null;
}
const FUNIL_VENDAS_2 = 13389708, ETAPA_GRUPO_OFERTAS = 103287752;
const CAMPO_CANAL = 1043945, CANAL_INSTAGRAM_ORGANICO = 1013967;
const REGIAO: Record<string, string> = { goias: "Goiânia e região", para: "Marabá e região", internacional: "Viagens internacionais" };

/** Lead no VENDAS 2 › grupo de ofertas, ligado ao contato. Devolve o id. */
async function criarLead(contato: number, nome: string, slug: string, etiqueta: string): Promise<number | null> {
  const r = await kommo<{ _embedded: { leads: { id: number }[] } }>("/leads", { method: "POST", body: JSON.stringify([{
    name: `Grupo VIP ${REGIAO[slug] ?? slug} – ${nome}`.slice(0, 250), pipeline_id: FUNIL_VENDAS_2, status_id: ETAPA_GRUPO_OFERTAS,
    custom_fields_values: [{ field_id: CAMPO_CANAL, values: [{ enum_id: CANAL_INSTAGRAM_ORGANICO }] }],
    _embedded: { contacts: [{ id: contato }], tags: [{ name: etiqueta }] },
  }]) });
  return r?._embedded.leads[0]?.id ?? null;
}

type Contato = { id: number; custom_fields_values?: { field_code?: string | null; values: { value: string }[] }[] | null };

/** Contato existente pelo telefone ganha a etiqueta; senão, cria o contato com a etiqueta. Devolve o id. */
async function registrarNoKommo(nome: string, tel: string, etiqueta: string): Promise<number | null> {
  const alvo = chaveTel(tel);
  const busca = alvo ? await kommo<{ _embedded: { contacts: Contato[] } }>(`/contacts?query=${encodeURIComponent(alvo.slice(-8))}&limit=50`) : null;
  const existente = busca?._embedded.contacts.find((c) => (c.custom_fields_values ?? []).some((f) => f.field_code === "PHONE" && f.values.some((v) => chaveTel(String(v.value)) === alvo)));
  if (existente) {
    await kommo(`/contacts/${existente.id}`, { method: "PATCH", body: JSON.stringify({ tags_to_add: [{ name: etiqueta }] }) });
    return existente.id;
  }
  const r = await kommo<{ _embedded: { contacts: { id: number }[] } }>("/contacts", { method: "POST", body: JSON.stringify([{
    name: nome, custom_fields_values: [{ field_code: "PHONE", values: [{ value: `+55${tel}`, enum_code: "MOB" }] }],
    _embedded: { tags: [{ name: etiqueta }] },
  }]) });
  return r?._embedded.contacts[0]?.id ?? null;
}

const limite = new Map<string, number[]>();
function excedeu(ip: string) {
  const agora = Date.now(), l = (limite.get(ip) ?? []).filter((t) => agora - t < 10 * 60_000);
  l.push(agora); limite.set(ip, l);
  return l.length > 6;
}

Deno.serve(async (req) => {
  const origem = req.headers.get("origin"), h = cors(origem);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "POST") return json({ ok: false }, 405, h);
  if (!origem || !ORIGENS.includes(origem)) return json({ ok: false, erro: "origem" }, 403, h);
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "?";
  let b: Record<string, unknown>;
  try { b = JSON.parse((await req.text()).slice(0, 4000)); } catch { return json({ ok: false, erro: "json" }, 400, h); }
  if (String(b.site_web ?? "")) return json({ ok: true, link: null }, 200, h); // robô (campo escondido preenchido)
  if (excedeu(ip)) return json({ ok: false, erro: "Muitas tentativas. Espere alguns minutos e tente de novo." }, 429, h);

  const slug = String(b.grupo ?? "").slice(0, 30);
  const nome = String(b.nome ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  let tel = dig(b.telefone); if (tel.length >= 12 && tel.startsWith("55")) tel = tel.slice(2);
  if (nome.length < 2) return json({ ok: false, erro: "Informe seu nome." }, 400, h);
  if (!(tel.length === 11 && tel[2] === "9") && tel.length !== 10) return json({ ok: false, erro: "Confira o WhatsApp com DDD." }, 400, h);

  const [g] = await banco<{ slug: string; etiqueta: string; link: string | null; ativo: boolean }[]>(`grupos_vip?slug=eq.${encodeURIComponent(slug)}&select=slug,etiqueta,link,ativo`).catch(() => []) ?? [];
  if (!g || !g.ativo) return json({ ok: false, erro: "Grupo indisponível no momento." }, 404, h);

  const [ins] = await banco<{ id: string }[]>("grupos_vip_inscricoes", { method: "POST", body: JSON.stringify({ grupo: g.slug, nome, telefone: tel }) }).catch(() => []) ?? [];
  try {
    const id = await registrarNoKommo(nome, tel, g.etiqueta);
    if (id && ins?.id) await banco(`grupos_vip_inscricoes?id=eq.${ins.id}`, { method: "PATCH", body: JSON.stringify({ kommo_contato_id: id }) }).catch(() => null);
    if (id) {
      const ja = await banco<{ kommo_lead_id: number }[]>(`grupos_vip_inscricoes?telefone=eq.${tel}&kommo_lead_id=not.is.null&select=kommo_lead_id&limit=1`).catch(() => []) ?? [];
      if (!ja.length) {
        const lead = await criarLead(id, nome, g.slug, g.etiqueta);
        if (lead && ins?.id) await banco(`grupos_vip_inscricoes?id=eq.${ins.id}`, { method: "PATCH", body: JSON.stringify({ kommo_lead_id: lead }) }).catch(() => null);
      }
    }
  } catch (e) {
    console.error("[grupos-vip] Kommo", String(e).slice(0, 160)); // inscrição guardada; o link é entregue mesmo assim
  }
  return json({ ok: true, link: g.link }, 200, h);
});
