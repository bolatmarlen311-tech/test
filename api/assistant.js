// AI assistant for CRM managers.
// The browser sends the signed-in user's Supabase access token; this function
// checks that the user is a CRM member, reads the CRM data with that user's
// own token (so row-level security still applies), and asks OpenRouter.
// The OpenRouter key lives only in the Vercel environment (OPENROUTER_API_KEY).

const SB_URL = 'https://kyyknmegwrnixvrabrvd.supabase.co';
const SB_KEY = 'sb_publishable__MItlRp4TtaqFOtSnxuP-Q_WKEt4RxF';
const MODEL = process.env.OPENROUTER_MODEL || 'anthropic/claude-sonnet-4.5';

const STAGES = { lead: 'Новый лид', talk: 'Переговоры', invoice: 'Счёт выставлен', paid: 'Оплачено', shipped: 'Отгружено', lost: 'Отказ' };

async function sb(path, token, init = {}) {
  const r = await fetch(SB_URL + path, {
    ...init,
    headers: { apikey: SB_KEY, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  if (!r.ok) throw Object.assign(new Error('supabase ' + r.status), { status: r.status });
  return r.json();
}

const PT = { retail: 'розница', opt: 'опт', dealer: 'дилер' };

function context(d, currency) {
  const mgr = Object.fromEntries(d.managers.map(m => [m.id, m.name]));
  const prod = Object.fromEntries(d.products.map(p => [p.id, p.name]));
  const cli = Object.fromEntries(d.clients.map(c => [c.id, c.company || c.name]));
  const sum = deal => (deal.items || []).reduce((a, i) => a + (+i.qty || 0) * (+i.price || 0), 0);
  const lines = [];
  lines.push(`Валюта: ${currency}. Сегодня: ${new Date().toISOString().slice(0, 10)}.`);
  lines.push('\n# Менеджеры');
  for (const m of d.managers) lines.push(`- ${m.name}${m.role ? ' (' + m.role + ')' : ''}${m.phone ? ', ' + m.phone : ''}`);
  lines.push('\n# Товары (название | размер | артикул | бренд | ед. | закупка | дилер | опт | розница | остаток | минимум | кратность | срок поставки, дн.). Если остатка не хватает — товар под заказ.');
  for (const p of d.products) lines.push(`- ${p.name} | ${p.size || ''} | ${p.sku || ''} | ${p.brand || ''} | ${p.unit} | ${p.cost} | ${+p.price_dealer} | ${+p.price_opt} | ${+p.price} | ${+p.stock} | ${+p.min} | ${+p.multiple || ''} | ${+p.lead_days || ''}`);
  lines.push('\n# Клиенты (клиент | контакт | телефон | город | менеджер | тип цены | заметки)');
  for (const c of d.clients) lines.push(`- ${c.company || c.name} | ${c.name} | ${c.phone || ''} | ${c.city || ''} | ${mgr[c.manager_id] || 'не назначен'} | ${PT[c.price_type] || 'розница'} | ${(c.note || '').slice(0, 200)}`);
  lines.push('\n# Сделки (дата | название | клиент | менеджер | этап | сумма | позиции)');
  for (const x of d.deals) {
    const items = (x.items || []).map(i => `${prod[i.pid] || 'товар'} ×${i.qty} по ${i.price}`).join('; ');
    lines.push(`- ${x.date} | ${x.title} | ${cli[x.client_id] || 'без клиента'} | ${mgr[x.manager_id] || 'не назначен'} | ${STAGES[x.stage] || x.stage} | ${sum(x)} | ${items}${x.note ? ' | заметка: ' + x.note.slice(0, 200) : ''}`);
  }
  return lines.join('\n');
}

async function openrouter(messages, maxTokens) {
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.OPENROUTER_API_KEY,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://crm-torgovlya.vercel.app',
      'X-Title': 'CRM Torgovlya',
    },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, messages }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j?.error?.message || ('OpenRouter ' + r.status);
    throw Object.assign(new Error(r.status === 402 ? 'На счёте OpenRouter закончились деньги.' : r.status === 401 ? 'Ключ OpenRouter недействителен.' : msg), { upstream: true });
  }
  return { text: j?.choices?.[0]?.message?.content || '', model: j?.model || MODEL };
}

// Turns pasted catalogue text (copied from a web page or a price list) into product rows.
async function extractProducts(req, res, token, body) {
  const text = String(body.text || '').slice(0, 40000);
  if (!text.trim()) return res.status(400).json({ error: 'Пустой текст.' });
  try {
    const member = await sb('/rest/v1/rpc/is_crm_member', token, { method: 'POST', body: '{}' });
    if (member !== true) return res.status(403).json({ error: 'У вас нет доступа к CRM.' });
  } catch (e) {
    return res.status(e.status === 401 ? 401 : 502).json({ error: e.status === 401 ? 'Сессия истекла, войдите снова.' : 'Не удалось проверить доступ.' });
  }
  const system = `Из текста каталога или прайс-листа выпиши товары. Верни ТОЛЬКО JSON-массив без пояснений и без markdown:
[{"name":"полное название","sku":"артикул или код, если есть, иначе пустая строка","unit":"шт|м|компл|кг|л или пустая строка","price":число или 0}]
Цена — число без пробелов и валюты; если указано «от», бери это число. Не придумывай товары, артикулы и цены, которых нет в тексте. Пропускай рекламу, меню, отзывы и описания.`;
  try {
    const { text: out } = await openrouter([{ role: 'system', content: system }, { role: 'user', content: text }], 8000);
    const m = out.match(/\[[\s\S]*\]/);
    let products = [];
    try { products = m ? JSON.parse(m[0]) : []; } catch { products = []; }
    if (!Array.isArray(products)) products = [];
    products = products.slice(0, 1000).map(p => ({
      name: String(p?.name || '').slice(0, 300), sku: String(p?.sku || '').slice(0, 100),
      unit: String(p?.unit || '').slice(0, 20), price: Number(p?.price) || 0,
    })).filter(p => p.name);
    return res.status(200).json({ products });
  } catch (e) {
    return res.status(502).json({ error: e.upstream ? e.message : 'OpenRouter не ответил, попробуйте ещё раз.' });
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Только POST' });
  if (!process.env.OPENROUTER_API_KEY) return res.status(500).json({ error: 'Ключ OpenRouter не настроен в Vercel (OPENROUTER_API_KEY).' });

  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Войдите в CRM.' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  if (body?.mode === 'extract_products') return extractProducts(req, res, token, body);
  const history = Array.isArray(body?.messages) ? body.messages : [];
  const messages = history
    .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-12)
    .map(m => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!messages.length || messages[messages.length - 1].role !== 'user') return res.status(400).json({ error: 'Пустой вопрос.' });
  const currency = String(body?.currency || '₸').slice(0, 8);

  let data;
  try {
    const member = await sb('/rest/v1/rpc/is_crm_member', token, { method: 'POST', body: '{}' });
    if (member !== true) return res.status(403).json({ error: 'У вас нет доступа к CRM.' });
    const [managers, products, costs, clients, deals] = await Promise.all([
      sb('/rest/v1/managers?select=id,name,role,phone&limit=200', token),
      sb('/rest/v1/products?select=id,name,sku,size,unit,brand,multiple,lead_days,price,price_opt,price_dealer,stock,min&limit=1000', token),
      sb('/rest/v1/product_costs?select=product_id,cost&limit=5000', token).catch(() => []),
      sb('/rest/v1/clients?select=id,name,company,phone,city,note,manager_id,price_type&limit=1000', token),
      sb('/rest/v1/deals?select=title,client_id,manager_id,stage,date,note,items&order=date.desc&limit=400', token),
    ]);
    // warehouse roles cannot read purchase prices: keep them out of the assistant too
    const role = await sb('/rest/v1/rpc/crm_role', token, { method: 'POST', body: '{}' }).catch(() => '');
    const seesCost = ['admin', 'head', 'manager'].includes(role);
    const cost = Object.fromEntries((costs || []).map(c => [c.product_id, +c.cost]));
    for (const p of products) p.cost = seesCost ? (cost[p.id] || Math.round((+p.price_dealer || 0) * 85) / 100) : '—';
    data = { managers, products, clients, deals };
  } catch (e) {
    return res.status(e.status === 401 ? 401 : 502).json({ error: e.status === 401 ? 'Сессия истекла, войдите снова.' : 'Не удалось прочитать данные CRM.' });
  }

  const system = `Ты помощник менеджеров по продажам в CRM оптовой торговли. Отвечай по-русски, коротко и по делу.
Опирайся только на данные CRM ниже; если данных не хватает, так и скажи и не выдумывай цифры, имена и цены.
У каждого клиента свой тип цены (розница, опт или дилер): в предложениях и счетах бери цену товара этого типа, а закупочные цены клиентам не называй.
Суммы считай аккуратно и указывай валюту. Можешь писать письма, коммерческие предложения, планы звонков и закупок.
Ты не можешь сам менять данные в CRM — подскажи менеджеру, что сделать.

=== ДАННЫЕ CRM ===
${context(data, currency)}`;

  try {
    const { text: reply, model } = await openrouter([{ role: 'system', content: system }, ...messages], 1500);
    return res.status(200).json({ reply, model });
  } catch (e) {
    return res.status(502).json({ error: e.upstream ? e.message : 'OpenRouter не ответил, попробуйте ещё раз.' });
  }
}
