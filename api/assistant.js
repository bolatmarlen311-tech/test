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
const OPS = { to_pick: 'передан на склад', picking: 'в сборке', shortage: 'недостача на складе', picked: 'собран', ready: 'готов к отгрузке', shipped: 'отгружен', delivered: 'доставлен' };
const KIND = { call: 'звонок', meet: 'встреча', msg: 'сообщение', note: 'заметка' };
const RN = { admin: 'администратор', head: 'руководитель отдела продаж', manager: 'менеджер по продажам', warehouse: 'заведующий складом', loader: 'грузчик', logistics: 'логист' };

// how the CRM is meant to be used, per role: the assistant teaches new staff from this
const GUIDE = {
  common: `Как устроена CRM: разделы Обзор, Мой день, Воронка сделок, Клиенты, Товары и склад, Склад, Доставка, Сотрудники, Помощник.
Путь заказа: Новый лид → Переговоры → Счёт выставлен → Оплачено → менеджер в карточке сделки жмёт «Передать на склад» → завсклад назначает грузчика («Начать сборку») → грузчик собирает по ячейкам и отмечает позиции, жмёт «Собрано» или «Недостача» → завсклад проверяет, указывает места и паллеты, «Готово к отгрузке» → логист указывает машину и водителя, «Отгружено», потом «Доставлено» (при самовывозе это делает завсклад). Списание со склада — при отгрузке.
Пока заказ на складе, менеджер не может менять позиции: нужно попросить завсклада вернуть заказ.
Цены: у клиента тип цены (розница, опт, дилер). Минимальная цена продажи — самая низкая из трёх; ниже неё продаёт только РОП. Кратность: товар продаётся по N единиц (бухты), CRM предлагает округлить. Если свободного остатка нет — товар под заказ, срок поставки в карточке товара.`,
  manager: `Правила менеджера: у каждой открытой сделки должен быть «Следующий шаг» с датой. После каждого звонка или встречи запиши контакт в журнал клиента. Каждое утро открывай «Мой день». Счёт без оплаты больше 3 дней — напомни клиенту. Клиент без покупок больше 30 дней — позвони и предложи. К трубам предлагай фитинги («+ Фитинги к товарам»). Оплаченный заказ сразу передавай на склад и проверь адрес доставки.`,
  head: `Правила РОП: в «Моём дне» видна сводка по менеджерам — просроченные шаги, сделки без шага, забытые клиенты. Согласовывает цены ниже минимальной, раздаёт доступы, следит, чтобы оплаченные заказы уходили на склад в тот же день.`,
  warehouse: `Правила завсклада: раздел «Склад» — колонки К сборке, В сборке, Недостача, Собрано, Готово. Назначь грузчика, печатай листы сборки, проверяй собранное. Недостачу оформляй с причиной — менеджер увидит её. Следи за списком «Не хватает под резервы» и «Мало на складе». Цены не меняет, закупку не видит.`,
  loader: `Правила грузчика: в разделе «Склад» только твои заказы. Собирай по ячейкам сверху вниз, отмечай каждую позицию галочкой, затем «Собрано». Если чего-то нет — «Недостача» и напиши, чего не хватает.`,
  logistics: `Правила логиста: раздел «Доставка» — Готово к отгрузке, В пути, Доставлено. Перед выездом укажи машину и водителя, жми «Отгружено»; после передачи клиенту — «Доставлено». Адрес и телефон клиента в карточке заказа.`,
};
const guideFor = role => GUIDE.common + '\n' + (GUIDE[role] || '') + (role === 'admin' || role === 'head' ? '\n' + GUIDE.manager : '');

const ymd = d => new Date(d).toISOString().slice(0, 10);

function context(d, currency, opt = {}) {
  const mgr = Object.fromEntries(d.managers.map(m => [m.id, m.name]));
  const prod = Object.fromEntries(d.products.map(p => [p.id, p.name + (p.size ? ' ' + p.size : '')]));
  const cli = Object.fromEntries(d.clients.map(c => [c.id, c.company || c.name]));
  const sum = deal => (deal.items || []).reduce((a, i) => a + (+i.qty || 0) * (+i.price || 0), 0);
  const lines = [];
  lines.push(`Валюта: ${currency}. Сегодня: ${ymd(Date.now())}.`);
  lines.push('\n# Сотрудники');
  for (const m of d.managers) lines.push(`- ${m.name}${m.role ? ' (' + m.role + ')' : ''}${m.phone ? ', ' + m.phone : ''}`);
  if (!opt.noProducts) {
    lines.push('\n# Товары (название | размер | артикул | бренд | ед. | закупка | дилер | опт | розница | остаток | минимум | кратность | срок поставки, дн.). Если остатка не хватает — товар под заказ.');
    for (const p of d.products) lines.push(`- ${p.name} | ${p.size || ''} | ${p.sku || ''} | ${p.brand || ''} | ${p.unit} | ${p.cost} | ${+p.price_dealer} | ${+p.price_opt} | ${+p.price} | ${+p.stock} | ${+p.min} | ${+p.multiple || ''} | ${+p.lead_days || ''}`);
  }
  lines.push('\n# Клиенты (клиент | контакт | телефон | город | менеджер | тип цены | последний контакт | заметки)');
  for (const c of d.clients) lines.push(`- ${c.company || c.name} | ${c.name} | ${c.phone || ''} | ${c.city || ''} | ${mgr[c.manager_id] || 'не назначен'} | ${PT[c.price_type] || 'розница'} | ${c.last_contact || 'нет'} | ${(c.note || '').slice(0, 200)}`);
  lines.push('\n# Сделки (дата | название | клиент | менеджер | этап | склад | следующий шаг | сумма | позиции)');
  for (const x of d.deals) {
    const items = (x.items || []).map(i => `${prod[i.pid] || 'товар'} ×${i.qty} по ${i.price}`).join('; ');
    lines.push(`- ${x.date} | ${x.title} | ${cli[x.client_id] || 'без клиента'} | ${mgr[x.manager_id] || 'не назначен'} | ${STAGES[x.stage] || x.stage} | ${OPS[x.ops_status] || ''}${x.ops_note ? ' (' + x.ops_note.slice(0, 120) + ')' : ''} | ${x.next_step ? x.next_step.slice(0, 150) + (x.next_date ? ' до ' + x.next_date : '') : 'НЕТ'} | ${sum(x)} | ${items}${x.note ? ' | заметка: ' + x.note.slice(0, 200) : ''}`);
  }
  if (d.activities?.length) {
    lines.push('\n# Журнал контактов (дата | клиент | вид | кто | текст)');
    for (const a of d.activities) lines.push(`- ${String(a.at).slice(0, 10)} | ${cli[a.client_id] || ''} | ${KIND[a.kind] || a.kind} | ${a.by} | ${(a.text || '').slice(0, 300)}`);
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

async function loadData(token) {
  const member = await sb('/rest/v1/rpc/is_crm_member', token, { method: 'POST', body: '{}' });
  if (member !== true) throw Object.assign(new Error('forbidden'), { status: 403 });
  const role = await sb('/rest/v1/rpc/crm_role', token, { method: 'POST', body: '{}' }).catch(() => '');
  const [managers, products, costs, clients, deals, activities] = await Promise.all([
    sb('/rest/v1/managers?select=id,name,role,phone,email,dept&limit=200', token),
    sb('/rest/v1/products?select=id,name,sku,size,unit,brand,multiple,lead_days,price,price_opt,price_dealer,stock,min,related&limit=1000', token),
    sb('/rest/v1/product_costs?select=product_id,cost&limit=5000', token).catch(() => []),
    sb('/rest/v1/clients?select=id,name,company,phone,city,note,manager_id,price_type,last_contact&limit=1000', token),
    sb('/rest/v1/deals?select=id,title,client_id,manager_id,stage,date,note,items,ops_status,ops_note,next_step,next_date,delivery_date&order=date.desc&limit=400', token),
    sb('/rest/v1/activities?select=client_id,deal_id,kind,text,at,by&order=at.desc&limit=300', token).catch(() => []),
  ]);
  // warehouse roles cannot read purchase prices: keep them out of the assistant too
  const seesCost = ['admin', 'head', 'manager'].includes(role);
  const cost = Object.fromEntries((costs || []).map(c => [c.product_id, +c.cost]));
  for (const p of products) p.cost = seesCost ? (cost[p.id] || Math.round((+p.price_dealer || 0) * 85) / 100) : '—';
  return { role, data: { managers, products, clients, deals, activities } };
}

const BASE = `Ты помощник сотрудников в CRM оптовой торговли сантехникой. Отвечай по-русски, коротко и по делу.
Опирайся только на данные CRM ниже; если данных не хватает, так и скажи и не выдумывай цифры, имена и цены.
У каждого клиента свой тип цены (розница, опт или дилер): в предложениях и счетах бери цену товара этого типа, а закупочные цены клиентам не называй.
Суммы считай аккуратно и указывай валюту. Ты не можешь сам менять данные в CRM — подскажи сотруднику, что нажать и где.
Ты наставник: если сотрудник спрашивает, как работать, объясняй по шагам по инструкции его роли; если видишь в данных упущение (нет следующего шага, счёт без оплаты, забытый клиент, недостача), скажи об этом.`;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Только POST' });
  if (!process.env.OPENROUTER_API_KEY) return res.status(500).json({ error: 'Ключ OpenRouter не настроен в Vercel (OPENROUTER_API_KEY).' });

  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Войдите в CRM.' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  if (body?.mode === 'extract_products') return extractProducts(req, res, token, body);
  const currency = String(body?.currency || '₸').slice(0, 8);
  const userEmail = (() => { try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).email || ''; } catch { return ''; } })().toLowerCase();

  let role, data;
  try {
    ({ role, data } = await loadData(token));
  } catch (e) {
    if (e.status === 403) return res.status(403).json({ error: 'У вас нет доступа к CRM.' });
    return res.status(e.status === 401 ? 401 : 502).json({ error: e.status === 401 ? 'Сессия истекла, войдите снова.' : 'Не удалось прочитать данные CRM.' });
  }
  const meStaff = data.managers.find(m => (m.email || '').toLowerCase() === userEmail);
  const who = `Сейчас с тобой говорит: ${meStaff ? meStaff.name : userEmail || 'сотрудник'}, роль — ${RN[role] || role}.`;

  let messages, maxTokens = 1500;
  if (body?.mode === 'day_plan') {
    if (!['admin', 'head', 'manager'].includes(role)) return res.status(403).json({ error: 'План на день — для отдела продаж.' });
    // a manager always gets their own plan; the head may ask for any manager's
    let mid = role === 'manager' ? (meStaff?.id || '') : String(body.managerId || '');
    const m = data.managers.find(x => x.id === mid);
    if (mid) {
      data.deals = data.deals.filter(d => d.manager_id === mid);
      const cl = new Set(data.clients.filter(c => c.manager_id === mid).map(c => c.id));
      for (const d of data.deals) if (d.client_id) cl.add(d.client_id);
      data.clients = data.clients.filter(c => cl.has(c.id));
      data.activities = data.activities.filter(a => cl.has(a.client_id));
    }
    const hints = (Array.isArray(body.hints) ? body.hints : []).slice(0, 60).map(h => '- ' + String(h).slice(0, 300)).join('\n');
    const system = `${BASE}\n${who}\n${guideFor('manager')}\n\n=== ДАННЫЕ CRM${m ? ' (менеджер ' + m.name + ')' : ' (весь отдел)'} ===\n${context(data, currency)}`;
    messages = [{ role: 'system', content: system }, { role: 'user', content:
`Составь план на сегодня${m ? ' для менеджера ' + m.name : ' для отдела продаж (по каждому менеджеру)'}.
Сигналы, которые CRM нашла автоматически:
${hints || '- нет'}

Формат: не больше 10 пунктов по важности (сначала деньги: неоплаченные счета, оплаченные, но не переданные на склад, недостачи; потом просроченные шаги; потом забытые клиенты и допродажи).
Для каждого пункта: **кому / какая сделка** — что сделать и зачем (одна строка), и готовая фраза для звонка или сообщения в WhatsApp (1–2 предложения, с конкретным товаром или суммой из данных).
В конце одной строкой: что записать в CRM после звонков (журнал контактов и следующий шаг).` }];
    maxTokens = 2200;
  } else if (body?.mode === 'deal_help') {
    if (!['admin', 'head', 'manager'].includes(role)) return res.status(403).json({ error: 'Подсказки по сделке — для отдела продаж.' });
    const deal = data.deals.find(d => d.id === String(body.dealId || ''));
    if (!deal) return res.status(404).json({ error: 'Сделка не найдена — сначала сохраните её.' });
    const client = data.clients.find(c => c.id === deal.client_id);
    const other = data.deals.filter(d => d.client_id && d.client_id === deal.client_id && d.id !== deal.id);
    const acts = data.activities.filter(a => a.client_id && a.client_id === deal.client_id);
    const inDeal = new Set((deal.items || []).map(i => i.pid));
    const prodIds = new Set([...inDeal]);
    for (const p of data.products) if (inDeal.has(p.id)) for (const r of p.related || []) prodIds.add(r);
    const focus = { ...data, deals: [deal, ...other].slice(0, 30), clients: client ? [client] : [], activities: acts.slice(0, 60), products: data.products.filter(p => prodIds.has(p.id)) };
    const system = `${BASE}\n${who}\n${guideFor(role)}\n\n=== СДЕЛКА И ЕЁ КЛИЕНТ (первая сделка — текущая) ===\n${context(focus, currency)}`;
    messages = [{ role: 'system', content: system }, { role: 'user', content:
`Помоги с текущей сделкой «${deal.title}». Ответь коротко, по разделам:
1. Где мы сейчас (одна строка).
2. Что упущено или забыто (по правилам CRM и по истории клиента). Если всё в порядке — так и скажи.
3. Следующий шаг: одно конкретное действие и срок — первой строкой раздела, в формате «ШАГ: … | СРОК: ГГГГ-ММ-ДД».
4. Допродажа: что ещё предложить (только товары из данных, с ценой по типу цены клиента).
5. Готовое сообщение клиенту для WhatsApp (до 5 предложений).` }];
    maxTokens = 1400;
  } else {
    const history = Array.isArray(body?.messages) ? body.messages : [];
    const chat = history
      .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-12)
      .map(m => ({ role: m.role, content: m.content.slice(0, 4000) }));
    if (!chat.length || chat[chat.length - 1].role !== 'user') return res.status(400).json({ error: 'Пустой вопрос.' });
    const system = `${BASE}\n${who}\n\n=== ИНСТРУКЦИЯ ДЛЯ РОЛИ ===\n${guideFor(role)}\n\n=== ДАННЫЕ CRM ===\n${context(data, currency)}`;
    messages = [{ role: 'system', content: system }, ...chat];
  }

  try {
    const { text: reply, model } = await openrouter(messages, maxTokens);
    return res.status(200).json({ reply, model });
  } catch (e) {
    return res.status(502).json({ error: e.upstream ? e.message : 'OpenRouter не ответил, попробуйте ещё раз.' });
  }
}
