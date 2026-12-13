// Recebe os formulários da LP Water Turismo (visto, passaporte, Viagem Programada)
// e cria o lead no Kommo: funil VENDAS 1 — visto em PREPARAR PROPOSTA, os demais em RESERVA — com contato, etiquetas e nota.
// v18: passaporte (hoje R$ 170) com Pix (Asaas) + cartão (InfinitePay); e-mail só depois do pagamento; Fornecedor = Passaporte e Total de Pax no lead.
// v19: semáforo/disjuntor do Kommo em todas as chamadas; se o Kommo estiver fora, o pedido fica na fila (kommo_fila),
//      o passaporte já mostra Pix/cartão (cobrança com lead 0) e o lead é criado depois, ligado à cobrança.
// v20: contagem de cliques da bio também em Planejar, Falar com especialista e grupos VIP.
// v21: lead novo do site marca "Canal de aquisição" sozinho: Site (LP), ou Instagram (orgânico) se veio da bio (análise de visto).
//      Sai a busca do campo "Origem" (não existe no Kommo; era uma chamada à toa por pedido).
// v22: Pix do passaporte pelo QR Code estático do Asaas (mesmo modelo das cobranças do Kommo desde 05/12): não cria cliente
//      nem cobrança no Asaas; o pagamento é reconhecido pelo pixQrCodeId no aviso que vai para o HUB.
// v23: assessoria de passaporte a R$ 170 por pessoa (a cada 5, 1 cortesia), igual à página publicada em 13/12/2026.
// v24: visto e passaporte com telefone que já existia no Kommo: o e-mail informado vai para esse contato
//      (principal se não tinha nenhum; senão, entra como mais um).
// O token do Kommo fica no segredo KOMMO_TOKEN do Supabase — nunca no site.

const KOMMO_SUBDOMINIO = Deno.env.get("KOMMO_SUBDOMINIO") ?? "waterturismo";
const FUNIL = Deno.env.get("LP_KOMMO_FUNIL") ?? "VENDAS 1";
const ETAPA = Deno.env.get("LP_KOMMO_ETAPA") ?? "RESERVA";
const ETAPA_VISTO = Deno.env.get("LP_KOMMO_ETAPA_VISTO") ?? "PREPARAR PROPOSTA"; // análise/proposta de visto; se não existir, cai em RESERVA
const ORIGEM = "Site Water Turismo";
const ORIGENS_PERMITIDAS = [
  "https://waterturismo.com.br",
  "https://www.waterturismo.com.br",
  "https://waterturismo.github.io",
];

const PRECO_PASSAPORTE = 170;
const TAXA_PF = 257.25;
const PLANOS: Record<string, number> = { Essencial: 250, Superior: 400, Luxo: 600 };

// ---------- utilidades ----------
const normalizar = (t: string) =>
  t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const digitos = (s: unknown) => String(s ?? "").replace(/\D/g, "");
/** Só ASCII (o Asaas recusa acentos e "·" na descrição/referência do QR Code). */
const ascii = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/·/g, "-").replace(/[^\x20-\x7E]/g, "").replace(/\s+/g, " ").trim();
const txt = (s: unknown, max = 200) => String(s ?? "").trim().slice(0, max);
const brl = (v: number) => "R$ " + v.toLocaleString("pt-BR", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
const nomeOk = (s: string) => s.split(/\s+/).filter(Boolean).length >= 2 && s.length <= 120;
const emailOk = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) && s.length <= 120;
const telOk = (s: string) => { const d = digitos(s); return d.length >= 10 && d.length <= 13; };
const telE164 = (s: string) => { let d = digitos(s); if (!d.startsWith("55") || d.length <= 11) d = "55" + d; return "+" + d; };
function cpfOk(s: string) {
  const d = digitos(s); if (d.length !== 11 || /^(\d)\1+$/.test(d)) return false;
  let t = 0; for (let i = 0; i < 9; i++) t += +d[i] * (10 - i); let r = (t * 10) % 11; if (r === 10) r = 0; if (r !== +d[9]) return false;
  t = 0; for (let i = 0; i < 10; i++) t += +d[i] * (11 - i); r = (t * 10) % 11; if (r === 10) r = 0; return r === +d[10];
}
const inteiro = (v: unknown, min: number, max: number) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n >= min && n <= max ? n : null; };

// Limite simples por IP (melhor esforço, por instância): 6 envios a cada 10 minutos.
const tentativas = new Map<string, number[]>();
function excedeuLimite(ip: string) {
  const agora = Date.now(), janela = 10 * 60_000;
  const lista = (tentativas.get(ip) ?? []).filter((t) => agora - t < janela);
  lista.push(agora); tentativas.set(ip, lista);
  return lista.length > 6;
}

// ---------- Kommo ----------
// Semáforo e disjuntor do Kommo (tabela kommo_disjuntor): no máximo 4 chamadas/s somando todo o sistema;
// 429 ou 403 de bloqueio → pausa geral (evita o bloqueio longo de 15/11/2026).
async function rpcBanco(nome: string, corpo: unknown): Promise<unknown> {
  const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/rpc/${nome}`, { method: "POST", signal: AbortSignal.timeout(5000),
    headers: { apikey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify(corpo) });
  return r.ok ? await r.json().catch(() => null) : null;
}
async function kommo<T>(caminho: string, init?: RequestInit): Promise<T | null> {
  const token = Deno.env.get("KOMMO_TOKEN");
  if (!token) throw new Error("KOMMO_TOKEN não configurado");
  const ms = Number(await rpcBanco("kommo_reservar", {}).catch(() => 0)) || 0;
  if (ms === -1 || ms === -2) throw new Error(ms === -1 ? "Kommo em pausa (disjuntor)" : "Kommo ocupado (semáforo)");
  if (ms > 0) await new Promise((ok) => setTimeout(ok, ms));
  const r = await fetch(`https://${KOMMO_SUBDOMINIO}.kommo.com/api/v4${caminho}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (r.status === 429 || r.status === 403) {
    const corpo = await r.clone().text().catch(() => "");
    if (r.status === 429 || /<html|nginx/i.test(corpo)) await rpcBanco("kommo_registrar_falha", { p_status: r.status, p_origem: "site" }).catch(() => null);
  }
  if (r.status === 204) return null;
  if (!r.ok) throw new Error(`Kommo ${r.status} em ${caminho}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
  return (await r.json()) as T;
}
type Funil = { id: number; name: string; _embedded: { statuses: { id: number; name: string }[] } };
type Campo = { id: number; name: string; type: string; enums?: { id: number; value: string }[] | null };

async function etapaDestino(nomeEtapa = ETAPA) {
  const funis = await kommo<{ _embedded: { pipelines: Funil[] } }>("/leads/pipelines");
  const funil = funis?._embedded.pipelines.find((p) => normalizar(p.name) === normalizar(FUNIL));
  if (!funil) throw new Error(`Funil "${FUNIL}" não encontrado`);
  const preferida = funil._embedded.statuses.find((s) => normalizar(s.name) === normalizar(nomeEtapa));
  if (preferida) return { pipeline_id: funil.id, status_id: preferida.id };
  if (nomeEtapa !== ETAPA) console.error(`[lp-leads] etapa "${nomeEtapa}" não encontrada em "${FUNIL}"; usando "${ETAPA}"`);
  const etapa = funil._embedded.statuses.find((s) => normalizar(s.name) === normalizar(ETAPA));
  if (!etapa) throw new Error(`Etapa "${ETAPA}" não encontrada em "${FUNIL}"`);
  return { pipeline_id: funil.id, status_id: etapa.id };
}
// Canal de aquisição (campo do lead): Site (LP) por padrão; Instagram (orgânico) quando a pessoa veio da bio.
const CAMPO_CANAL = 1043945, CANAL_SITE = 1013965, CANAL_INSTAGRAM = 1013967;
function chaveTel(t: string) {
  let d = digitos(t);
  if (d.length >= 12 && d.startsWith("55")) d = d.slice(2);
  if (d.length === 11 && d[2] === "9") d = d.slice(0, 2) + d.slice(3);
  return d.length === 10 ? d : null;
}
type ContatoBusca = { id: number; custom_fields_values?: { field_code?: string | null; values: { value: string }[] }[] | null };
async function contatoExistente(tel: string) {
  const alvo = chaveTel(tel); if (!alvo) return undefined;
  const r = await kommo<{ _embedded: { contacts: ContatoBusca[] } }>(`/contacts?query=${encodeURIComponent(alvo.slice(-8))}&limit=50`);
  return r?._embedded.contacts.find((c) => (c.custom_fields_values ?? []).some((f) =>
    f.field_code === "PHONE" && f.values.some((v) => chaveTel(String(v.value)) === alvo)));
}

// ---------- Asaas (Pix) ----------
// A chave fica no HUB (Integrações › Pagamentos), na tabela integracao_asaas deste mesmo banco — nunca no site.
// A cobrança é registrada em "cobrancas" (origem "site"): o aviso de Pix pago chega ao HUB, que confere no Asaas,
// cria a nota, preenche o grupo PAGAMENTO e move o lead para a etapa PAGO. Sem a chave, o site segue sem Pix.
const SB_URL = Deno.env.get("SUPABASE_URL")!, SB_CHAVE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
async function banco<T>(caminho: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${SB_URL}/rest/v1/${caminho}`, {
    ...init, signal: AbortSignal.timeout(8000),
    headers: { apikey: SB_CHAVE, Authorization: `Bearer ${SB_CHAVE}`, "Content-Type": "application/json", Prefer: "return=representation", ...(init?.headers ?? {}) },
  });
  if (!r.ok) throw new Error(`banco ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
  return (await r.json().catch(() => null)) as T;
}
type CfgAsaas = { chave: string; sandbox: boolean };
async function cfgAsaas(): Promise<CfgAsaas | null> {
  const l = await banco<{ chave: string | null; sandbox: boolean }[]>("integracao_asaas?id=eq.true&select=chave,sandbox").catch(() => []);
  return l?.[0]?.chave ? { chave: l[0].chave, sandbox: l[0].sandbox === true } : null;
}
async function asaas<T>(c: CfgAsaas, metodo: string, caminho: string, corpo?: unknown): Promise<T> {
  const r = await fetch(`${c.sandbox ? "https://api-sandbox.asaas.com/v3" : "https://api.asaas.com/v3"}${caminho}`, {
    method: metodo, signal: AbortSignal.timeout(10000),
    headers: { access_token: c.chave, "Content-Type": "application/json", "User-Agent": "WT-LP" },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  if (!r.ok) throw new Error(`Asaas ${r.status} em ${caminho}: ${(await r.text().catch(() => "")).slice(0, 300)}`);
  return (await r.json()) as T;
}
// Grupo PAGAMENTO do lead no Kommo (o HUB usa os mesmos campos).
const CAMPO_STATUS_PAG = 1043859, STATUS_AGUARDANDO = 1013717, CAMPO_PIX = 1043867;
// Lead de passaporte: "Fornecedor:" = Passaporte e "Total de Pax's:".
const CAMPO_FORNECEDOR = 117590, FORNECEDOR_PASSAPORTE = 545416, CAMPO_TOTAL_PAX = 252928;
// Compra pelo site: "Consultor" = Lucyanno só na criação do lead (a equipe pode trocar depois no Kommo).
const CAMPO_CONSULTOR = 263974, CONSULTOR_LUCYANNO = 217110;
// Viagem Programada: "Fornecedor:" = VIAGEM PROGRAMADA, grupo VIAGEM PROGRAMADA e grupo Contrato (nome e CPF).
const FORNECEDOR_PROGRAMADA = 207728, CAMPO_PLANO = 1043929, CAMPO_PARCELAS = 1043931, CAMPO_VENCIMENTO1 = 1043935;
const ENUM_PLANO: Record<string, number> = { Essencial: 1013927, Superior: 1013929, Luxo: 1013931 };
const ENUM_PARCELAS: Record<number, number> = { 12: 1013935, 18: 1013937, 24: 1013939 };
const CAMPO_CONTRATO_NOME = 1032283, CAMPO_CONTRATO_CPF = 1032281, CAMPO_ENDERECO_CONTATO = 254354;
function enderecoKommo(e: Record<string, string>) {
  return { field_id: CAMPO_ENDERECO_CONTATO, values: [
    { value: [e.rua, e.numero].filter(Boolean).join(", "), subtype: "address_line_1" },
    ...(e.complemento || e.bairro ? [{ value: [e.complemento, e.bairro].filter(Boolean).join(" · "), subtype: "address_line_2" }] : []),
    { value: e.cidade, subtype: "city" },
    ...(e.estado ? [{ value: e.estado, subtype: "state" }] : []),
    ...(e.cep ? [{ value: e.cep, subtype: "zip" }] : []),
    { value: "BR", subtype: "country" },
  ] };
}
/** Contato que já existia: e-mail do site vira o principal (é para ele que vai o contrato) e o endereço é atualizado. */
async function atualizarContatoProgramada(id: number, email: string, endereco: Record<string, string>) {
  const c = await kommo<{ custom_fields_values?: { field_code?: string | null; values: { value: string; enum_code?: string }[] }[] | null }>(`/contacts/${id}`);
  const lista = (c?.custom_fields_values ?? []).find((f) => f.field_code === "EMAIL")?.values ?? [];
  if (String(lista[0]?.value ?? "").trim().toLowerCase() !== email) {
    const outros = lista.filter((v) => String(v.value ?? "").trim().toLowerCase() !== email).map((v) => ({ value: v.value, enum_code: v.enum_code ?? "OTHER" }));
    await kommo(`/contacts/${id}`, { method: "PATCH", body: JSON.stringify({ custom_fields_values: [{ field_code: "EMAIL", values: [{ value: email, enum_code: "WORK" }, ...outros] }] }) });
  }
  if (endereco.rua && endereco.cidade) await kommo(`/contacts/${id}`, { method: "PATCH", body: JSON.stringify({ custom_fields_values: [enderecoKommo(endereco)] }) });
}
/** Visto e passaporte: contato que já existia (mesmo telefone) recebe o e-mail informado — principal se não tinha nenhum; senão, mais um. */
async function emailNoContatoExistente(c: ContatoBusca, email: string) {
  if (!emailOk(email)) return;
  const lista = ((c.custom_fields_values ?? []).find((f) => f.field_code === "EMAIL")?.values ?? []) as { value: string; enum_code?: string }[];
  if (lista.some((v) => String(v.value ?? "").trim().toLowerCase() === email)) return;
  const valores = lista.length ? [...lista.map((v) => ({ value: v.value, enum_code: v.enum_code ?? "OTHER" })), { value: email, enum_code: "OTHER" }] : [{ value: email, enum_code: "WORK" }];
  await kommo(`/contacts/${c.id}`, { method: "PATCH", body: JSON.stringify({ custom_fields_values: [{ field_code: "EMAIL", values: valores }] }) });
  console.log("[lp-leads] e-mail no contato existente", { contato: c.id, principal: !lista.length });
}
/** Avisa o HUB para gerar e enviar o contrato da Viagem Programada (mesma senha interna do receptor do Kommo). */
async function avisarHubContrato(leadId: number) {
  const url = Deno.env.get("SUPABASE_URL")!, chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const s = await fetch(`${url}/rest/v1/segredos_internos?nome=eq.hub_contratos&select=valor`, { headers: { apikey: chave, Authorization: `Bearer ${chave}` } });
  const senha = s.ok ? ((await s.json()) as { valor: string }[])[0]?.valor : undefined;
  if (!senha) throw new Error("senha interna indisponível");
  const r = await fetch(`${HUB_AVISOS}/api/contratos/kommo`, { method: "POST", signal: AbortSignal.timeout(55000),
    headers: { Authorization: `Bearer ${senha}`, "Content-Type": "application/json" },
    body: JSON.stringify({ lead: { id: leadId, custom_fields_values: [{ field_id: CAMPO_FORNECEDOR, values: [{ enum_id: FORNECEDOR_PROGRAMADA }] }] } }) });
  console.log("[lp-leads] contrato programada", { leadId, status: r.status, resposta: (await r.text().catch(() => "")).slice(0, 160) });
}

// ---------- InfinitePay (cartão) ----------
// Chave e handle no HUB (tabela integracao_infinitepay). Juros do parcelamento por conta de quem paga.
// O aviso de cartão pago vai para o HUB, que confere na InfinitePay e marca a mesma cobrança (e cancela o Pix).
const HUB_AVISOS = Deno.env.get("HUB_AVISOS") ?? "https://indique.waterturismo.com.br";
const PAGINA_OBRIGADO = Deno.env.get("PAGINA_OBRIGADO") ?? "https://pagamento.waterturismo.com.br/pagar/obrigado";
async function linkCartao(orderNsu: string, valor: number, p: { nome: string; email: string; telefone: string }): Promise<string | null> {
  const l = await banco<{ handle: string | null; chave: string | null; webhook_segredo: string | null }[]>("integracao_infinitepay?id=eq.true&select=handle,chave,webhook_segredo").catch(() => []);
  const c = l?.[0];
  if (!c?.handle || !c.chave || !c.webhook_segredo) return null;
  const ate = new Date(Date.now() - 3 * 3600 * 1000 + 24 * 3600 * 1000).toISOString().slice(0, 19) + "-03:00";
  const tel = digitos(p.telefone);
  const r = await fetch("https://api.checkout.infinitepay.io/links", {
    method: "POST", signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", "X-Api-Key": c.chave },
    body: JSON.stringify({
      handle: c.handle, order_nsu: orderNsu,
      items: [{ quantity: 1, price: Math.round(valor * 100), description: "Water Turismo · Assessoria Passaporte" }],
      redirect_url: PAGINA_OBRIGADO, webhook_url: `${HUB_AVISOS}/api/infinitepay/webhook?k=${c.webhook_segredo}`,
      customer: { name: p.nome, ...(p.email ? { email: p.email } : {}), phone_number: tel.startsWith("55") ? `+${tel}` : `+55${tel}` },
      options: { assured_installments: 0, single_payment: true, valid_until: ate, payment_methods_enabled: ["credit_card"] },
    }),
  });
  const texto = await r.text();
  if (!r.ok) throw new Error(`InfinitePay ${r.status}: ${texto.slice(0, 200)}`);
  const m = texto.match(/"(?:url|link|checkout_url|payment_url|invoice_url)"\s*:\s*"(https:[^"]+)"/);
  if (!m) throw new Error(`InfinitePay sem link: ${texto.slice(0, 160)}`);
  return m[1].replace(/\\\//g, "/");
}

/** Cobrança do site: Pix (Asaas) + cartão (InfinitePay) numa só cobrança. Pago um, o HUB cancela o outro. */
async function criarCobranca(leadId: number, valor: number, p: { nome: string; email: string; telefone: string; cpf: string; titulo: string }, pedido?: string) {
  // Sem lead (Kommo fora): número próprio do pedido; o lead é ligado depois pela fila.
  const orderNsu = leadId ? `WT${leadId}-${Date.now().toString(36)}` : `WTP-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const falhas: string[] = [];
  let pix: { pedido: string; qr: string; img: string } | null = null;
  const c = await cfgAsaas();
  if (c && valor >= 5) {
    try {
      const chaves = await asaas<{ data?: { key?: string; status?: string }[] }>(c, "GET", "/pix/addressKeys?status=ACTIVE&limit=10");
      const addressKey = (chaves.data ?? []).find((x) => x.key && (!x.status || x.status === "ACTIVE"))?.key;
      if (!addressKey) throw new Error("nenhuma chave Pix ativa no Asaas");
      const exp = new Date(Date.now() - 3 * 3600 * 1000 + 24 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");
      const qr = await asaas<{ id?: string; payload?: string; encodedImage?: string }>(c, "POST", "/pix/qrCodes/static", {
        addressKey, value: valor, format: "ALL", expirationDate: exp, allowsMultiplePayments: false,
        description: ascii(`${p.nome.split(" ")[0]} - Passaporte Water Turismo`).slice(0, 37),
        externalReference: ascii(`${leadId ? `Lead ${leadId}` : `Pedido ${orderNsu}`} - ${p.nome}`).slice(0, 100),
      });
      if (!qr.id || !qr.payload) throw new Error("Asaas não devolveu o QR Code");
      let payload = qr.payload;
      if (!payload.startsWith("000201")) { try { const dec = atob(payload); if (dec.startsWith("000201")) payload = dec; } catch { /* mantém */ } }
      if (!qr.encodedImage) throw new Error("Asaas não devolveu a imagem do QR Code");
      pix = { pedido: qr.id, qr: payload, img: qr.encodedImage };
    } catch (e) { falhas.push(`Pix: ${String(e).slice(0, 160)}`); }
  }
  let cartao: string | null = null;
  try { cartao = await linkCartao(orderNsu, valor, p); } catch (e) { falhas.push(`Cartão: ${String(e).slice(0, 160)}`); }
  if (falhas.length) console.error("[lp-leads] cobrança", leadId, falhas.join(" | "));
  if (!pix && !cartao) return null;
  const expira = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  await banco("cobrancas", { method: "POST", body: JSON.stringify({
    kommo_lead_id: leadId, valor_centavos: Math.round(valor * 100), order_nsu: orderNsu, origem: "site", cliente_nome: p.nome, expira_em: expira,
    asaas_qr_id: pix?.pedido ?? null, pix_payload: pix?.qr ?? null, pix_imagem: pix?.img ?? null, checkout_url: cartao, servico: "Assessoria Passaporte",
    erro: falhas.length ? falhas.join(" | ").slice(0, 300) : (pedido ? `aguardando lead (${pedido})` : null),
  }) }).catch((e) => console.error("[lp-leads] registrar cobrança", leadId, String(e).slice(0, 200)));
  if (leadId) await kommo(`/leads/${leadId}`, { method: "PATCH", body: JSON.stringify({ custom_fields_values: [
    { field_id: CAMPO_STATUS_PAG, values: [{ enum_id: STATUS_AGUARDANDO }] }, { field_id: CAMPO_PIX, values: [{ value: pix?.qr ?? "" }] },
  ] }) }).catch((e) => console.error("[lp-leads] campos pagamento", leadId, String(e).slice(0, 200)));
  return { pix: pix ? { ...pix, valor: valor.toFixed(2), nsu: orderNsu } : null, cartao, nsu: orderNsu, falhas };
}

// A tela do Pix pergunta se já foi pago: primeiro no banco (o HUB marca ao receber o aviso), depois direto no Asaas.
async function pixPago(id: string): Promise<boolean> {
  const antigo = /^pay_[A-Za-z0-9_]{4,60}$/.test(id);
  if (!antigo && !/^[A-Za-z0-9_-]{6,80}$/.test(id)) return false;
  const l = await banco<{ situacao: string }[]>(`cobrancas?${antigo ? "asaas_id" : "asaas_qr_id"}=eq.${encodeURIComponent(id)}&select=situacao`).catch(() => []);
  if (l?.[0]?.situacao === "pago") return true;
  if (!l?.length) return false; // só responde por cobranças criadas pelo site
  const c = await cfgAsaas();
  if (!c) return false;
  if (antigo) { const p = await asaas<{ status?: string }>(c, "GET", `/payments/${id}`); return p.status === "RECEIVED" || p.status === "CONFIRMED"; }
  const r = await asaas<{ data?: { status?: string }[] }>(c, "GET", `/payments?pixQrCodeId=${encodeURIComponent(id)}&limit=10`);
  return (r.data ?? []).some((p) => p.status === "RECEIVED" || p.status === "CONFIRMED");
}

// Lead de visto ainda aberto (nem ganho 142 nem perdido 143) desse contato, para reaproveitar em vez de duplicar.
type LeadBusca = { id: number; name?: string; status_id: number; pipeline_id: number; updated_at?: number; _embedded?: { tags?: { name: string }[] } };
async function leadVistoAberto(contatoId: number): Promise<LeadBusca | null> {
  const c = await kommo<{ _embedded?: { leads?: { id: number }[] } }>(`/contacts/${contatoId}?with=leads`);
  const ids = (c?._embedded?.leads ?? []).map((l) => l.id).slice(-50);
  if (!ids.length) return null;
  const r = await kommo<{ _embedded: { leads: LeadBusca[] } }>(`/leads?${ids.map((id) => `filter[id][]=${id}`).join("&")}&limit=50`);
  const ehVisto = (l: LeadBusca) => normalizar(l.name ?? "").includes("visto") || (l._embedded?.tags ?? []).some((t) => normalizar(t.name).includes("visto"));
  const abertos = (r?._embedded.leads ?? []).filter((l) => l.status_id !== 142 && l.status_id !== 143 && ehVisto(l));
  abertos.sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
  return abertos[0] ?? null;
}

// Respostas da análise de perfil (opcional), vindas da página de visto, agrupadas em blocos na nota.
function analiseTexto(a: unknown): string[] {
  if (!a || typeof a !== "object") return [];
  const o = a as Record<string, unknown>;
  if (!Array.isArray(o.respostas)) return [];
  const out: string[] = ["", "RESPOSTAS DA ANÁLISE DE PERFIL (o cliente não viu resultado — analisar e retornar pelo WhatsApp)"];
  let grupoAtual = "";
  for (const r of o.respostas.slice(0, 50)) {
    if (!r || typeof r !== "object") continue;
    const x = r as Record<string, unknown>;
    const grupo = txt(x.grupo, 30) || "Respostas";
    if (grupo !== grupoAtual) { out.push("", grupo.toUpperCase()); grupoAtual = grupo; }
    out.push(`• ${txt(x.pergunta, 40)}: ${txt(x.resposta, 200)}`);
  }
  return out.length > 2 ? out : [];
}

// ---------- formulários ----------
type Programada = { plano: string; parcelas: number; vencimento: string; endereco: Record<string, string> };
type Pedido = { tipo: string; titulo: string; etiqueta: string; nome: string; telefone: string; email: string; nota: string[]; preco: number | null; cpf?: string; quantidade?: number; programada?: Programada };

function montarPedido(b: Record<string, unknown>): Pedido | string {
  const tipo = txt(b.tipo, 20);
  const nome = txt(b.nome, 120), email = txt(b.email, 120).toLowerCase(), tel = txt(b.whatsapp, 20);
  if (!nomeOk(nome)) return "nome";
  // Passaporte: o e-mail é pedido só depois do pagamento (no formulário de cada pessoa).
  if (!(tipo === "passaporte" && !email) && !emailOk(email)) return "email";
  if (!telOk(tel)) return "whatsapp";
  if (b.consentimento_lgpd !== true) return "consentimento";

  if (tipo === "visto") {
    const qb = inteiro(b.qtd_b1b2, 0, 20), qn = inteiro(b.qtd_baba, 0, 20);
    if (qb === null || qn === null || qb + qn < 1) return "quantidade";
    const partes = [qb ? `${qb} B1/B2` : "", qn ? `${qn} babá` : ""].filter(Boolean).join(" + ");
    return { tipo, nome, email, telefone: tel, etiqueta: "Visto B1/B2", preco: null,
      titulo: `${b.analise ? "Análise visto" : "Proposta visto"} – ${nome} (${partes})`,
      nota: [b.analise ? `Análise de perfil para visto americano enviada pelo site.` : `Pedido de PROPOSTA de assessoria para visto americano, enviado pelo site.`,
        `Solicitantes: ${partes}.` + (Math.floor(qb / 5) ? ` Tem direito a ${Math.floor(qb / 5)} cortesia(s) (a cada 5 B1/B2, 1 cortesia).` : ""),
        `Contato: ${nome} · ${tel} · ${email}`, ...analiseTexto(b.analise)] };
  }

  const cpf = txt(b.cpf, 14), nasc = txt(b.nascimento, 10);
  if (!cpfOk(cpf)) return "cpf";
  // Passaporte: só nome, CPF, e-mail e WhatsApp (os dados de cada pessoa vêm no formulário depois do pagamento).
  if (tipo !== "passaporte" && !/^\d{4}-\d{2}-\d{2}$/.test(nasc)) return "nascimento";
  const e = (b.endereco && typeof b.endereco === "object" ? b.endereco : b) as Record<string, unknown>;
  const end = [txt(e.rua, 120) + (txt(e.numero, 15) ? ", " + txt(e.numero, 15) : ""), txt(e.complemento, 60), txt(e.bairro, 60),
    txt(e.cidade, 60) + (txt(e.uf, 2) ? "/" + txt(e.uf, 2) : ""), txt(e.cep, 9) ? "CEP " + txt(e.cep, 9) : ""].filter(Boolean).join(" · ");
  const dataBR = (s: string) => s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : "";
  const dados = [`Nome: ${nome}`, `CPF: ${cpf}`, ...(nasc ? [`Nascimento: ${dataBR(nasc)}`] : []), `WhatsApp: ${tel}`, ...(email ? [`E-mail: ${email}`] : []), ...(end ? [`Endereço: ${end}`] : [])];

  if (tipo === "passaporte") {
    const q = inteiro(b.quantidade, 1, 30); if (q === null) return "quantidade";
    if (b.ciente_taxa_pf !== true) return "ciente";
    const cort = Math.floor(q / 5), total = (q - cort) * PRECO_PASSAPORTE;
    return { tipo, nome, email, telefone: tel, cpf: digitos(cpf), etiqueta: "Passaporte", preco: total, quantidade: q,
      titulo: `Passaporte – ${nome} (${q})`,
      nota: [`Contratação de ASSESSORIA DE PASSAPORTE pelo site.`,
        `Passaportes: ${q}${cort ? ` (${cort} cortesia${cort > 1 ? "s" : ""})` : ""} · Assessoria: ${brl(total)}`,
        `Taxa da Polícia Federal (paga à PF): ${brl(q * TAXA_PF)} no total.`,
        `Cliente declarou estar ciente da taxa da PF.`, "", ...dados,
        "", "Pix e cartão gerados no site. Pago → o lead vai sozinho para venda fechada."] };
  }

  if (tipo === "programada") {
    const plano = txt(b.plano, 20), m = PLANOS[plano], n = inteiro(b.parcelas, 12, 36);
    if (!m) return "plano";
    if (n === null || ![12, 18, 24].includes(n)) return "parcelas";
    const venc = txt(b.vencimento_1o_boleto, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(venc)) return "vencimento";
    if (b.aceite_regras !== true) return "regras";
    const endereco = { rua: txt(e.rua, 120), numero: txt(e.numero, 15), complemento: txt(e.complemento, 60), bairro: txt(e.bairro, 60),
      cidade: txt(e.cidade, 60), estado: txt(e.uf, 2), cep: digitos(txt(e.cep, 9)) };
    return { tipo, nome, email, telefone: tel, etiqueta: "Viagem Programada", preco: m * n, cpf: digitos(cpf),
      programada: { plano, parcelas: n, vencimento: venc, endereco },
      titulo: `Viagem Programada ${plano} – ${nome}`,
      nota: [`Adesão à WATER VIAGEM PROGRAMADA pelo site.`,
        `Plano ${plano}: ${n}x de ${brl(m)} · Crédito total ${brl(m * n)}`,
        `1º vencimento escolhido: ${dataBR(venc)} (demais no mesmo dia dos meses seguintes).`,
        `Cliente aceitou as regras da Viagem Programada.`, "", ...dados,
        "", "O contrato é gerado e enviado sozinho para assinatura (1º o consultor, depois o cliente). Assinado por todos, o lead vai para venda fechada. Depois: enviar os boletos."] };
  }
  return "tipo";
}

const consultas = new Map<string, number[]>();
function excedeuConsultas(ip: string) {
  const agora = Date.now(), lista = (consultas.get(ip) ?? []).filter((t) => agora - t < 10 * 60_000);
  lista.push(agora); consultas.set(ip, lista); return lista.length > 120;
}

// ---------- estatística do site (link da bio e análise) ----------
// Sem dados pessoais: só página, evento, origem e tipo de aparelho. Grava em public.site_eventos (painel do Indique e Ganhe).
const ROBOS = /bot|crawl|spider|slurp|facebookexternalhit|whatsapp\/|telegrambot|preview|headless|lighthouse|curl|wget|python|axios|node-fetch|go-http|java\/|monitor|uptime|scan/i;
const ALVOS = ["lista_vip_black", "visto", "passaporte", "programada", "planejar_viagem", "falar_especialista", "grupo_goias", "grupo_para", "grupo_internacional"];
const sistemaDe = (ua: string) => /android/i.test(ua) ? "Android" : /iphone|ipad|ipod/i.test(ua) ? "iOS (iPhone/iPad)" : /windows/i.test(ua) ? "Windows"
  : /mac os x|macintosh/i.test(ua) ? "macOS" : /cros/i.test(ua) ? "ChromeOS" : /linux/i.test(ua) ? "Linux" : "Outro";
const aparelhoDe = (ua: string) => (/ipad|tablet/i.test(ua) || (/android/i.test(ua) && !/mobile/i.test(ua))) ? "Tablet" : /mobi|iphone|ipod|android/i.test(ua) ? "Celular" : "Computador";
const navegadorDe = (ua: string) => /instagram/i.test(ua) ? "Instagram (navegador do app)" : /fban|fbav|fb_iab/i.test(ua) ? "Facebook (navegador do app)"
  : /edg\//i.test(ua) ? "Edge" : /samsungbrowser/i.test(ua) ? "Samsung Internet" : /opr\/|opera/i.test(ua) ? "Opera" : /firefox|fxios/i.test(ua) ? "Firefox"
  : /crios|chrome/i.test(ua) ? "Chrome" : /safari/i.test(ua) ? "Safari" : "Outro";
function origemDe(marcacao: string, referencia: string, ua: string) {
  const m = marcacao.trim().toLowerCase().replace(/[^a-z0-9 _-]/g, "").slice(0, 40);
  const rot: Record<string, string> = { instagram: "Instagram", ig: "Instagram", facebook: "Facebook", fb: "Facebook", whatsapp: "WhatsApp", wpp: "WhatsApp", google: "Google", tiktok: "TikTok", bio: "Link da bio" };
  if (m) return rot[m] ?? m.charAt(0).toUpperCase() + m.slice(1);
  if (/instagram/i.test(ua)) return "Instagram";
  if (/fban|fbav|fb_iab/i.test(ua)) return "Facebook";
  let host = ""; try { host = referencia ? new URL(referencia).hostname.replace(/^www\./, "") : ""; } catch { host = ""; }
  if (!host) return "Direto";
  if (/waterturismo\.com\.br$/.test(host)) return "Site da Water Turismo";
  if (/instagram\.com$/.test(host)) return "Instagram";
  if (/facebook\.com$|fb\.me$/.test(host)) return "Facebook";
  if (/(^|\.)google\./.test(host)) return "Google";
  return host.slice(0, 60);
}
async function registrarEvento(pagina: string, evento: string, alvo: string | null, ua: string, marcacao = "", referencia = "") {
  const url = Deno.env.get("SUPABASE_URL"), chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !chave || ROBOS.test(ua) || !ua) return;
  const r = await fetch(`${url}/rest/v1/rpc/registrar_site_evento`, { method: "POST", signal: AbortSignal.timeout(5000),
    headers: { apikey: chave, Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p_pagina: pagina, p_evento: evento, p_alvo: alvo, p_origem: origemDe(marcacao, referencia, ua),
      p_sistema: sistemaDe(ua), p_aparelho: aparelhoDe(ua), p_navegador: navegadorDe(ua) }) });
  if (!r.ok) console.error("[lp-leads] evento não gravado", r.status, (await r.text().catch(() => "")).slice(0, 200));
}
const veioDaBio = (a: unknown) => !!a && typeof a === "object" && Array.isArray((a as { respostas?: unknown[] }).respostas) &&
  ((a as { respostas: { pergunta?: string; resposta?: string }[] }).respostas).some((r) => r?.pergunta === "Origem" && /bio do instagram/i.test(String(r?.resposta ?? "")));

// ---------- servidor ----------
function cors(origem: string | null) {
  const permitido = origem && ORIGENS_PERMITIDAS.includes(origem) ? origem : ORIGENS_PERMITIDAS[0];
  return { "Access-Control-Allow-Origin": permitido, "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type", "Vary": "Origin" };
}
const json = (corpo: unknown, status: number, h: Record<string, string>) =>
  new Response(JSON.stringify(corpo), { status, headers: { ...h, "Content-Type": "application/json" } });

/** Cria (ou reaproveita) o lead no Kommo para um pedido do site. Lança erro se o Kommo não responder. */
async function registrarNoKommo(p: Pedido, analise: unknown, ua: string, atraso?: string): Promise<{ leadId: number; reaproveitado: boolean; existente: boolean }> {
    const [destino, existente] = await Promise.all([etapaDestino(p.tipo === "visto" ? ETAPA_VISTO : ETAPA), contatoExistente(p.telefone)]);
    // Visto e passaporte: o e-mail informado vai para o contato que já existia com esse telefone.
    if (existente && p.email && (p.tipo === "visto" || p.tipo === "passaporte"))
      await emailNoContatoExistente(existente, p.email).catch((e) => console.error("[lp-leads] e-mail contato", existente.id, String(e).slice(0, 200)));
    // Visto: se o contato já tem um lead de visto aberto, a nova análise entra nele como nota (sem criar outro lead).
    if (p.tipo === "visto" && existente) {
      const aberto = await leadVistoAberto(existente.id).catch((e) => { console.error("[lp-leads] busca lead aberto", String(e).slice(0, 200)); return null; });
      if (aberto) {
        await kommo("/leads", { method: "PATCH", body: JSON.stringify([{ id: aberto.id, tags_to_add: [{ name: ORIGEM }, { name: p.etiqueta }] }]) })
          .catch((e) => console.error("[lp-leads] etiquetas lead aberto", aberto.id, String(e).slice(0, 200)));
        const texto = ["NOVO ENVIO PELO SITE — este contato já tinha este lead de visto aberto, então as informações foram anotadas aqui (nenhum lead novo foi criado).", "",
          ...p.nota, "", `Enviado em ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}.`].join("\n");
        await kommo("/leads/notes", { method: "POST", body: JSON.stringify([{ entity_id: aberto.id, note_type: "common", params: { text: texto } }]) });
        console.log("[lp-leads] lead reaproveitado", { tipo: p.tipo, leadId: aberto.id });
        if (veioDaBio(analise)) await registrarEvento("/analise", "envio", null, ua).catch(() => {});
        return { leadId: aberto.id, reaproveitado: true, existente: !!existente };
      }
    }
    const contato = existente ? { id: existente.id } : {
      name: p.nome,
      custom_fields_values: [
        { field_code: "PHONE", values: [{ value: telE164(p.telefone), enum_code: "MOB" }] },
        ...(p.email ? [{ field_code: "EMAIL", values: [{ value: p.email, enum_code: "WORK" }] }] : []),
        ...(p.programada?.endereco.rua && p.programada.endereco.cidade ? [enderecoKommo(p.programada.endereco)] : []),
      ],
    };
    const lead = {
      name: p.titulo, ...destino,
      ...(p.preco ? { price: Math.round(p.preco) } : {}),
      ...(() => {
        // Passaporte: Fornecedor = Passaporte e Total de Pax's (o Salesbot da venda fechada usa os dois para criar o lead do funil PASSAPORTE).
        const extras = p.tipo === "passaporte" ? [
          { field_id: CAMPO_FORNECEDOR, values: [{ enum_id: FORNECEDOR_PASSAPORTE }] },
          { field_id: CAMPO_TOTAL_PAX, values: [{ value: String(p.quantidade ?? 1) }] },
          { field_id: CAMPO_CONSULTOR, values: [{ enum_id: CONSULTOR_LUCYANNO }] },
        ] : p.tipo === "programada" && p.programada ? [
          { field_id: CAMPO_FORNECEDOR, values: [{ enum_id: FORNECEDOR_PROGRAMADA }] },
          { field_id: CAMPO_PLANO, values: [{ enum_id: ENUM_PLANO[p.programada.plano] }] },
          { field_id: CAMPO_PARCELAS, values: [{ enum_id: ENUM_PARCELAS[p.programada.parcelas] }] },
          { field_id: CAMPO_VENCIMENTO1, values: [{ value: Math.floor(Date.parse(`${p.programada.vencimento}T12:00:00-03:00`) / 1000) }] },
          { field_id: CAMPO_CONSULTOR, values: [{ enum_id: CONSULTOR_LUCYANNO }] },
          { field_id: CAMPO_CONTRATO_NOME, values: [{ value: p.nome }] },
          ...(p.cpf ? [{ field_id: CAMPO_CONTRATO_CPF, values: [{ value: p.cpf }] }] : []),
        ] : [];
        const canal = { field_id: CAMPO_CANAL, values: [{ enum_id: veioDaBio(analise) ? CANAL_INSTAGRAM : CANAL_SITE }] };
        return { custom_fields_values: [canal, ...extras] };
      })(),
      _embedded: {
        tags: [{ name: ORIGEM }, { name: p.etiqueta }, ...(existente ? [{ name: "Contato já existia no Kommo" }] : [])],
        contacts: [contato],
      },
    };
    const criado = await kommo<{ id: number }[]>("/leads/complex", { method: "POST", body: JSON.stringify([lead]) });
    const leadId = criado?.[0]?.id;
    if (!leadId) throw new Error("Kommo não devolveu o lead");
    const texto = [...(atraso ? [`⏳ Lead criado com atraso: o site recebeu o pedido em ${atraso}, quando o Kommo estava fora do ar.`, ""] : []), ...p.nota, ...(existente ? ["", "Atenção: este telefone já existia no Kommo. Confira se a pessoa já foi cliente."] : []),
      "", `Enviado em ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}.`].join("\n");
    await kommo("/leads/notes", { method: "POST", body: JSON.stringify([{ entity_id: leadId, note_type: "common", params: { text: texto } }]) })
      .catch((e) => console.error("[lp-leads] nota falhou", leadId, String(e).slice(0, 200)));
    console.log("[lp-leads] lead criado", { tipo: p.tipo, leadId });
    if (p.tipo === "visto" && veioDaBio(analise)) await registrarEvento("/analise", "envio", null, ua).catch(() => {});

    // Viagem Programada: contato antigo recebe e-mail e endereço do site; o HUB gera e envia o contrato (em segundo plano).
    if (p.tipo === "programada" && p.programada) {
      const prog = p.programada, email = p.email;
      const trabalho = (async () => {
        if (existente) await atualizarContatoProgramada(existente.id, email, prog.endereco).catch((e) => console.error("[lp-leads] contato programada", leadId, String(e).slice(0, 200)));
        await avisarHubContrato(leadId).catch((e) => console.error("[lp-leads] aviso contrato", leadId, String(e).slice(0, 200)));
      })();
      // deno-lint-ignore no-explicit-any
      const er = (globalThis as any).EdgeRuntime;
      if (er?.waitUntil) er.waitUntil(trabalho); else await trabalho;
    }
    return { leadId, reaproveitado: false, existente: !!existente };
}

Deno.serve(async (req: Request) => {
  const origem = req.headers.get("origin"), h = cors(origem);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "POST") return json({ ok: false, erro: "método" }, 405, h);

  // Aviso antigo do Mercado Pago (desativado: o Pix agora é pelo Asaas, com aviso para o HUB).
  if (new URL(req.url).searchParams.get("mp") === "1") return new Response("ok", { status: 200 });

  if (!origem || !ORIGENS_PERMITIDAS.includes(origem)) return json({ ok: false, erro: "origem" }, 403, h);

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "?";
  const bruto = await req.text();
  if (bruto.length > 20000) return json({ ok: false, erro: "tamanho" }, 413, h);
  let b: Record<string, unknown>;
  try { b = JSON.parse(bruto); } catch { return json({ ok: false, erro: "json" }, 400, h); }

  // Estatística de visita/clique (link da bio e análise).
  if (b.acao === "evento") {
    const pagina = txt(b.pagina, 20), evento = txt(b.evento, 10), alvo = txt(b.alvo, 40) || null;
    const ok = (["/bio", "/analise"].includes(pagina) && (evento === "visita" || (evento === "clique" && pagina === "/bio" && alvo !== null && ALVOS.includes(alvo))))
      || (pagina === "/viagem-programada" && (evento === "visita" || evento === "inicio"));
    if (ok && !excedeuConsultas(ip)) await registrarEvento(pagina, evento, evento === "clique" ? alvo : null, req.headers.get("user-agent") ?? "", txt(b.marcacao, 60), txt(b.referencia, 300))
      .catch((e) => console.error("[lp-leads] evento", String(e).slice(0, 200)));
    return new Response(null, { status: 204, headers: h });
  }

  // A tela do Pix pergunta de tempos em tempos se o pagamento já caiu.
  if (b.acao === "status_pix") {
    if (excedeuConsultas(ip)) return json({ ok: false, erro: "limite" }, 429, h);
    try { return json({ ok: true, pago: await pixPago(txt(b.pedido, 80)) }, 200, h); }
    catch (e) { console.error("[lp-leads] status pix", String(e).slice(0, 200)); return json({ ok: true, pago: false }, 200, h); }
  }
  // Fila (kommo-fila): cria o lead de um pedido que chegou com o Kommo fora e liga a cobrança a ele.
  if (b.acao === "concluir_pedido") {
    const seg = (await banco<{ valor: string }[]>("segredos_internos?nome=eq.hub_contratos&select=valor").catch(() => []))?.[0]?.valor;
    if (!seg || req.headers.get("authorization") !== `Bearer ${seg}`) return json({ ok: false, erro: "não autorizado" }, 401, h);
    const chave = txt(b.chave, 80);
    const item = (await banco<{ payload: Record<string, unknown> }[]>(`kommo_fila?chave=eq.${encodeURIComponent(chave)}&concluido_em=is.null&select=payload`))?.[0];
    if (!item) return json({ ok: true, nada: true }, 200, h);
    const pl = item.payload as { pedido: Pedido; analise: unknown; recebido: string; order_nsu: string | null; lead_id?: number };
    try {
      let leadId = Number(pl.lead_id) || 0;
      if (!leadId) {
        leadId = (await registrarNoKommo(pl.pedido, pl.analise, "", pl.recebido)).leadId;
        await rpcBanco("kommo_enfileirar", { p_tipo: "site_pedido", p_chave: chave, p_payload: { lead_id: leadId } }); // não cria em dobro se algo abaixo falhar
      }
      if (pl.order_nsu) {
        const [c] = await banco<{ situacao: string; pix_payload: string | null; valor_centavos: number }[]>(
          `cobrancas?order_nsu=eq.${encodeURIComponent(pl.order_nsu)}&select=situacao,pix_payload,valor_centavos`);
        await banco(`cobrancas?order_nsu=eq.${encodeURIComponent(pl.order_nsu)}&kommo_lead_id=eq.0`, { method: "PATCH", body: JSON.stringify({ kommo_lead_id: leadId, erro: null }) });
        if (c?.situacao === "pago") {
          // Já pago antes de o lead existir: o HUB aplica o pagamento no lead (campos, nota, venda fechada).
          const r = await fetch(`${HUB_AVISOS}/api/pagamentos/reaplicar`, { method: "POST", signal: AbortSignal.timeout(55000),
            headers: { Authorization: `Bearer ${seg}`, "Content-Type": "application/json" }, body: JSON.stringify({ order_nsu: pl.order_nsu }) });
          if (!r.ok) throw new Error(`HUB reaplicar ${r.status}`);
        } else if (c) {
          if (c.situacao === "aguardando") await kommo(`/leads/${leadId}`, { method: "PATCH", body: JSON.stringify({ custom_fields_values: [
            { field_id: CAMPO_STATUS_PAG, values: [{ enum_id: STATUS_AGUARDANDO }] }, { field_id: CAMPO_PIX, values: [{ value: c.pix_payload ?? "" }] }] }) });
          await kommo("/leads/notes", { method: "POST", body: JSON.stringify([{ entity_id: leadId, note_type: "common", params: { text: c.situacao === "aguardando"
            ? `💳 Pagamento gerado no site em ${pl.recebido} · ${brl(c.valor_centavos / 100)} · Assessoria Passaporte · válido por 24 h\nAguardando pagamento. Pago, o lead vai sozinho para venda fechada.`
            : `⌛ O Pix/cartão gerado no site em ${pl.recebido} (${brl(c.valor_centavos / 100)}) não foi pago dentro de 24 h.` } }]) });
        }
      }
      return json({ ok: true, leadId }, 200, h);
    } catch (e) {
      console.error("[lp-leads] concluir pedido", chave, String(e).slice(0, 200));
      return json({ ok: false, erro: String(e).slice(0, 120) }, 503, h);
    }
  }
  if (excedeuLimite(ip)) return json({ ok: false, erro: "limite" }, 429, h);
  if (txt(b.site_web)) return json({ ok: true }, 200, h); // campo anti-robô preenchido: ignora em silêncio

  const p = montarPedido(b);
  if (typeof p === "string") return json({ ok: false, erro: `campo inválido: ${p}` }, 422, h);

  const ua = req.headers.get("user-agent") ?? "";
  if (p.tipo === "programada") await registrarEvento("/viagem-programada", "envio", null, ua).catch(() => {});
  let reg: Awaited<ReturnType<typeof registrarNoKommo>> | null = null;
  try {
    reg = await registrarNoKommo(p, b.analise, ua);
  } catch (e) {
    // Kommo fora do ar (ou em pausa): guarda o pedido na fila e segue. O lead é criado quando o Kommo voltar.
    console.error("[lp-leads] Kommo indisponível, pedido vai para a fila", p.tipo, String(e).slice(0, 200));
    try {
      const chave = `pedido:${crypto.randomUUID()}`;
      const recebido = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
      let cob: Awaited<ReturnType<typeof criarCobranca>> | null = null;
      if (p.tipo === "passaporte" && p.preco && p.cpf) {
        cob = await criarCobranca(0, p.preco, { nome: p.nome, email: p.email, telefone: p.telefone, cpf: p.cpf, titulo: p.titulo }, chave).catch(() => null);
      }
      const ok = await rpcBanco("kommo_enfileirar", { p_tipo: "site_pedido", p_chave: chave, p_payload: { pedido: p, analise: b.analise ?? null, recebido, order_nsu: cob?.nsu ?? null } });
      if (ok === null) {
        // Confere se gravou (a função não devolve nada): sem fila não dá para garantir o lead → plano B do WhatsApp.
        const l = await banco<{ id: number }[]>(`kommo_fila?chave=eq.${encodeURIComponent(chave)}&select=id`).catch(() => []);
        if (!l?.length) throw new Error("fila indisponível");
      }
      return json({ ok: true, pix: cob?.pix ?? null, cartao: cob?.cartao ?? null, adiado: true }, 200, h);
    } catch (e2) {
      console.error("[lp-leads] falha", p.tipo, String(e2).slice(0, 300));
      return json({ ok: false, erro: "kommo" }, 502, h);
    }
  }
  if (reg.reaproveitado) return json({ ok: true }, 200, h);
  const leadId = reg.leadId;
  try {
    let cob: Awaited<ReturnType<typeof criarCobranca>> | null = null;
    if (p.tipo === "passaporte" && p.preco && p.cpf) {
      try {
        cob = await criarCobranca(leadId, p.preco, { nome: p.nome, email: p.email, telefone: p.telefone, cpf: p.cpf, titulo: p.titulo });
        if (cob) {
          const meios = [cob.pix && "Pix", cob.cartao && "cartão em até 12x (juros por conta do cliente)"].filter(Boolean).join(" ou ");
          await kommo("/leads/notes", { method: "POST", body: JSON.stringify([{ entity_id: leadId, note_type: "common", params: { text:
            `💳 Pagamento gerado no site · ${brl(p.preco)} · Assessoria Passaporte · ${meios} · válido por 24 h\nAguardando pagamento. Pago, o lead vai sozinho para venda fechada.${cob.falhas.length ? `\n⚠️ ${cob.falhas.map((f) => f.split(":")[0]).join(" e ")} indisponível agora.` : ""}` } }]) }).catch(() => {});
        }
      } catch (e) { console.error("[lp-leads] cobrança falhou", leadId, String(e).slice(0, 300)); }
    }
    return json({ ok: true, pix: cob?.pix ?? null, cartao: cob?.cartao ?? null }, 200, h);
  } catch (e) {
    console.error("[lp-leads] falha", p.tipo, String(e).slice(0, 300));
    return json({ ok: false, erro: "kommo" }, 502, h);
  }
});
