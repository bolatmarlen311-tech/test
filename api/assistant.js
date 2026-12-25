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
const RN = { admin: 'администратор', head: 'руководитель отдела продаж', manager: 'менеджер по продажам', warehouse: 'заведующий складом', loader: 'грузчик', logistics: 'логист', mhead: 'руководитель монтажа', estimator: 'сметчик', foreman: 'прораб', tender_head: 'руководитель тендерного направления (госзакуп, Самрук-Казына)', tender: 'тендерный специалист' };
const TST = { found: 'найден', study: 'изучаем', prepare: 'готовим заявку', submitted: 'подана', results: 'итоги', won: 'выиграли', lost: 'проиграли', declined: 'отказались' };
const TROLES = ['admin', 'tender_head', 'tender', 'mhead', 'estimator'];
const OST = { lead: 'заявка', measure: 'замер', estimate: 'смета', contract: 'договор', work: 'в работе', done: 'сдан', closed: 'закрыт' };
const MONT = ['admin', 'head', 'mhead', 'estimator', 'foreman'];

// how the CRM is meant to be used, per role: the assistant teaches new staff from this
const GUIDE = {
  common: `Как устроена CRM: разделы Обзор, Мой день, Воронка сделок, Клиенты, Товары и склад, Склад, Доставка, Монтаж, Сотрудники, Помощник.
Путь заказа: Новый лид → Переговоры → Счёт выставлен → Оплачено → менеджер в карточке сделки жмёт «Передать на склад» → завсклад назначает грузчика («Начать сборку») → грузчик собирает по ячейкам и отмечает позиции, жмёт «Собрано» или «Недостача» → завсклад проверяет, указывает места и паллеты, «Готово к отгрузке» → логист указывает машину и водителя, «Отгружено», потом «Доставлено» (при самовывозе это делает завсклад). Списание со склада — при отгрузке.
Пока заказ на складе, менеджер не может менять позиции: нужно попросить завсклада вернуть заказ.
Цены: у клиента тип цены (розница, опт, дилер). Минимальная цена продажи — самая низкая из трёх; ниже неё продаёт только РОП. Кратность: товар продаётся по N единиц (бухты), CRM предлагает округлить. Если свободного остатка нет — товар под заказ, срок поставки в карточке товара.`,
  manager: `Правила менеджера: у каждой открытой сделки должен быть «Следующий шаг» с датой. После каждого звонка или встречи запиши контакт в журнал клиента. Каждое утро открывай «Мой день». Счёт без оплаты больше 3 дней — напомни клиенту. Клиент без покупок больше 30 дней — позвони и предложи. К трубам предлагай фитинги («+ Фитинги к товарам»). Оплаченный заказ сразу передавай на склад и проверь адрес доставки.`,
  head: `Правила РОП: в «Моём дне» видна сводка по менеджерам — просроченные шаги, сделки без шага, забытые клиенты. Согласовывает цены ниже минимальной, раздаёт доступы, следит, чтобы оплаченные заказы уходили на склад в тот же день.`,
  warehouse: `Правила завсклада: раздел «Склад» — колонки К сборке, В сборке, Недостача, Собрано, Готово. Назначь грузчика, печатай листы сборки, проверяй собранное. Недостачу оформляй с причиной — менеджер увидит её. Следи за списком «Не хватает под резервы» и «Мало на складе». Цены не меняет, закупку не видит.`,
  loader: `Правила грузчика: в разделе «Склад» только твои заказы. Собирай по ячейкам сверху вниз, отмечай каждую позицию галочкой, затем «Собрано». Если чего-то нет — «Недостача» и напиши, чего не хватает.`,
  montage: `Раздел «Монтаж» (строительно-монтажные работы): объекты проходят этапы Заявка → Замер → Смета → Договор → В работе → Сдан → Закрыт.
Смета объекта = материалы из каталога (по типу цены заказчика, с кратностью) + работы из «Прайса работ» (цена для заказчика и сдельная ставка бригаде за единицу: метр трубы, точку, прибор).
Сметчик составляет смету, руководитель монтажа утверждает. Если утверждённую смету изменить, она возвращается в черновик, прежняя версия сохраняется.
Материалы на объект прораб заказывает из сметы кнопкой «Заказать на объект» во вкладке «Материалы» — заказ идёт по обычной цепочке склада: завсклад → грузчик → логист.
Вкладка «Ведомость» — накопительная ведомость: по каждой позиции сметы сколько отпущено/выполнено и остаток; красным — перерасход.
Прораб отмечает выполненные работы во вкладке «Работы и акты» и жмёт «Сформировать акт» — в акт попадают записи, ещё не вошедшие в акты. Акт: черновик → отправлен заказчику → подписан → оплачен (подписан и оплачен отмечает руководитель монтажа). Бригаде начисляется по подписанным актам по ставкам из сметы.
Акт в CRM — печатная форма, а не официальный бланк.`,
  mhead: `Правила руководителя монтажа: утверждай сметы, следи в «Сводке» за долгами заказчиков, перерасходом и маржой (ниже 15% — плохо). Отмечай подписанные и оплаченные акты, вноси суммы, полученные от заказчика. Объекты без движения и без прораба — первыми.`,
  estimator: `Правила сметчика: на этапах «Замер» и «Смета» составь смету: материалы из каталога с учётом кратности и связанных фитингов, работы из прайса работ. Проверяй маржу. Держи прайс работ в актуальном виде (можно загрузить из Excel). После составления передай смету на утверждение руководителю монтажа.`,
  foreman: `Правила прораба: у каждого объекта должен быть следующий шаг с датой. Заказывай материалы из сметы заранее (за 1–2 дня). Каждый день отмечай выполненные работы с объёмом и бригадой. Раз в 1–2 недели формируй акт и отправляй заказчику. При перерасходе материалов сообщи сметчику.`,
  tenders: `Раздел «Тендеры»: два направления. «Госзакуп и Самрук-Казына» (goszakup.gov.kz, zakup.sk.kz) ведёт тендерный отдел (руководитель — Дана). «Строительные компании» — тендеры на монтаж у строительных компаний, у каждой своя площадка и условия; ведёт руководитель монтажа. Тендерный специалист помогает в обоих.
Этапы: Найден → Изучаем → Готовим заявку → Подана → Итоги → Выиграли / Проиграли / Отказались. В карточке: площадка, номер, ссылка, заказчик, БИН, бюджет заказчика, наша цена и снижение в %, сроки (вопросы, подача, вскрытие), расчёт (материалы из каталога и работы из прайса работ, маржа), чек-лист документов, файлы, обеспечение заявки и договора, итоги (победитель, его цена, причина проигрыша).
Выигранный тендер кнопкой «Выиграли → создать объект монтажа» становится объектом со сметой из расчёта. Сама CRM тендеры с площадок не скачивает — номер, ссылку и документы вносят вручную. Не давай юридических гарантий о требованиях площадок: советуй сверяться с тендерной документацией.`,
  tender_head: `Правила руководителя тендерного направления: каждое утро смотри «Мой день» — сроки подачи на 3 дня вперёд и неготовые документы. Распределяй тендеры по ответственным, следи за возвратом обеспечения. После итогов всегда записывай победителя, его цену и причину проигрыша — по ним видно, на сколько снижать цену.`,
  tender: `Правила тендерного специалиста: у каждого тендера — следующий шаг с датой и ответственный. Чек-лист документов закрывай заранее, не в последний день. Вопросы заказчику задавай до срока вопросов. Расчёт цены делай во вкладке «Расчёт», снижение от бюджета сверяй с маржой.`,
  logistics: `Правила логиста: раздел «Доставка» — Готово к отгрузке, В пути, Доставлено. Перед выездом укажи машину и водителя, жми «Отгружено»; после передачи клиенту — «Доставлено». Адрес и телефон клиента в карточке заказа.`,
};
const guideFor = role => GUIDE.common + '\n' + (MONT.includes(role) ? GUIDE.montage + '\n' : '') + (TROLES.includes(role) ? GUIDE.tenders + '\n' : '') + (GUIDE[role] || '') + (role === 'admin' || role === 'head' ? '\n' + GUIDE.manager : '');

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
  if (d.objects?.length) {
    const wk = Object.fromEntries((d.works || []).map(w => [w.id, w]));
    lines.push('\n# Монтаж: объекты (название | заказчик | адрес | этап | прораб | бригада | смета: материалы / работы / итого, статус | выполнено работ % | отпущено материалов | получено от заказчика | следующий шаг | акты)');
    for (const o of d.objects) {
      const mat = (o.materials || []).reduce((a, i) => a + i.qty * i.price, 0), w = (o.works || []).reduce((a, i) => a + i.qty * i.price, 0);
      const logs = (d.work_logs || []).filter(l => l.object_id === o.id);
      const doneW = logs.reduce((a, l) => a + (+l.qty || 0) * (+(o.works || []).find(x => x.wid === l.wid)?.price || +wk[l.wid]?.price || 0), 0);
      const shipped = d.deals.filter(x => x.object_id === o.id && x.stage === 'shipped').reduce((a, x) => a + sum(x), 0);
      const acts = (d.acts || []).filter(a => a.object_id === o.id).map(a => `№${a.no} ${a.status} ${+a.total}`).join(', ');
      lines.push(`- ${o.title} | ${cli[o.client_id] || ''} | ${o.address || ''} | ${OST[o.stage] || o.stage} | ${mgr[o.foreman_id] || 'не назначен'} | ${(d.crews || []).find(c => c.id === o.crew_id)?.name || ''} | ${mat} / ${w} / ${mat + w}, ${o.est_status === 'approved' ? 'утверждена' : 'черновик'} | ${w ? Math.round(doneW / w * 100) : 0}% | ${shipped} | ${+o.paid} | ${o.next_step ? o.next_step.slice(0, 150) + (o.next_date ? ' до ' + o.next_date : '') : 'НЕТ'} | ${acts || 'нет'}`);
      const est = [...(o.materials || []).map(i => `${prod[i.pid] || 'товар'} ×${i.qty} по ${i.price}`), ...(o.works || []).map(i => `${wk[i.wid]?.name || 'работа'} ×${i.qty} по ${i.price}`)].join('; ');
      if (est) lines.push(`  смета: ${est.slice(0, 1500)}`);
    }
    if (d.works?.length) {
      lines.push('\n# Прайс работ (работа | ед. | цена для заказчика' + (opt.rates ? ' | ставка бригаде' : '') + ')');
      for (const x of d.works) lines.push(`- ${x.name} | ${x.unit} | ${+x.price}${opt.rates ? ' | ' + (+x.rate) : ''}`);
    }
  }
  if (d.tenders?.length) {
    const wk = Object.fromEntries((d.works || []).map(w => [w.id, w]));
    lines.push('\n# Тендеры (направление | предмет | площадка | номер | заказчик | этап | ответственный | бюджет | наша цена | подача до | вопросы до | вскрытие | не готово документов | обеспечение | следующий шаг | итоги)');
    for (const t of d.tenders) {
      const need = (t.checklist || []).filter(c => !c.done).map(c => c.name);
      lines.push(`- ${t.direction === 'gov' ? 'госзакуп/Самрук' : 'стройкомпании'} | ${t.title} | ${t.platform || ''} | ${t.number || ''} | ${t.customer || ''} | ${TST[t.stage] || t.stage} | ${mgr[t.owner_id] || 'не назначен'} | ${+t.budget} | ${+t.our_price} | ${t.submit_deadline || ''} | ${t.q_deadline || ''} | ${t.open_date || ''} | ${need.length ? need.join(', ').slice(0, 300) : 'всё готово'} | ${+t.guarantee ? t.guarantee + (t.guarantee_returned ? ' возвращено' : t.guarantee_paid ? ' внесено ' + t.guarantee_paid : '') : ''} | ${t.next_step ? t.next_step.slice(0, 150) + (t.next_date ? ' до ' + t.next_date : '') : 'НЕТ'} | ${t.winner ? 'победитель ' + t.winner + ' ' + (+t.winner_price) : ''}${t.lost_reason ? ' причина: ' + t.lost_reason.slice(0, 200) : ''}`);
      const est = [...(t.materials || []).map(i => `${prod[i.pid] || 'товар'} ×${i.qty} по ${i.price}`), ...(t.works || []).map(i => `${wk[i.wid]?.name || 'работа'} ×${i.qty} по ${i.price}`)].join('; ');
      if (est) lines.push(`  расчёт: ${est.slice(0, 1200)}`);
      if (t.terms) lines.push(`  условия заказчика: ${t.terms.slice(0, 400)}`);
    }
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

// A photo or text of a customer's / foreman's request → lines matched to the catalogue.
// Step 1 reads the request (vision); step 2 picks each line's product among a local shortlist,
// so the whole catalogue is never sent to the model.
const NORM = s => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[φф⌀ø]\s*(?=\d)/g, ' ')
  .replace(/(\d),(\d)/g, '$1.$2').replace(/(\d)\s*[*х×x]\s*(?=\d)/g, '$1 ').replace(/[″"”“]/g, ' ')
  .replace(/([a-zа-я])(\d)/g, '$1 $2').replace(/(\d)([a-zа-я])/g, '$1 $2');
const TOK = s => {
  const n = NORM(s);
  const t = (n.match(/\d+\/\d+|\d+(?:\.\d+)?|[a-zа-я]{2,}/g) || [])
    .map(t => /^\d/.test(t) ? t.replace(/\.0+$/, '') : t.slice(0, 5)).filter(t => !['мм', 'mm', 'шт', 'для', 'с', 'из'].includes(t));
  // a size like 20-20-20 or 25 3.5 is one fact: keep the whole sequence as its own token too
  for (const m of n.match(/\d+(?:\.\d+)?(?:\s*[-\s]\s*\d+(?:\.\d+)?)+/g) || []) t.push('#' + m.split(/[-\s]+/).map(x => x.replace(/\.0+$/, '')).join('-'));
  return t;
};
function shortlist(products, query, n) {
  const qt = [...new Set(TOK(query))];
  if (!qt.length) return [];
  return products.map(p => {
    const pt = new Set(p._t);
    let s = 0;
    for (const t of qt) if (pt.has(t)) s += t[0] === '#' ? 6 : /^\d/.test(t) ? 3 : (p._w[t] || 1);
    return [s, p];
  }).filter(x => x[0] > 0).sort((a, b) => b[0] - a[0]).slice(0, n).map(x => x[1]);
}
async function readOrder(req, res, token, body) {
  const images = (Array.isArray(body.images) ? body.images : []).filter(u => /^data:image\/(jpeg|png|webp);base64,/.test(String(u))).slice(0, 4);
  const text = String(body.text || '').slice(0, 16000);
  // a specification already split into rows in the browser (Excel): only the catalogue match is left
  const pre = (Array.isArray(body.lines) ? body.lines : []).slice(0, 150);
  const hint = String(body.sec || '').slice(0, 40);
  if (!images.length && !text.trim() && !pre.length) return res.status(400).json({ error: 'Добавьте фото, файл или текст заявки.' });
  if (images.reduce((a, u) => a + u.length, 0) > 4_000_000) return res.status(413).json({ error: 'Фото слишком большие.' });
  let products, clients;
  try {
    const member = await sb('/rest/v1/rpc/is_crm_member', token, { method: 'POST', body: '{}' });
    if (member !== true) return res.status(403).json({ error: 'У вас нет доступа к CRM.' });
    [products, clients] = await Promise.all([
      sb('/rest/v1/products?select=id,name,size,sku,unit&limit=5000', token),
      sb('/rest/v1/clients?select=id,name,company&limit=2000', token).catch(() => []),
    ]);
  } catch (e) {
    return res.status(e.status === 401 ? 401 : 502).json({ error: e.status === 401 ? 'Сессия истекла, войдите снова.' : 'Не удалось прочитать каталог.' });
  }
  const read = `Ты читаешь заявку или спецификацию проекта на инженерные системы: фото рукописной записи, бланка, скриншот WhatsApp, текст от клиента или прораба, страницу спецификации оборудования, изделий и материалов (ГОСТ 21.110) разделов ОВ, ВК, ВН.
Верни ТОЛЬКО JSON без markdown:
{"lines":[{"raw":"строка как написано (наименование, тип/марка)","q":"что это за товар полными словами для поиска по каталогу","qty":число,"unit":"шт|м|компл|кг|уп или пусто","sec":"ОВ|ВК|ВН или пусто","sys":"система: Т1, В1, Т3, К1, П1 и т.п. или пусто"}],"client":"имя клиента/компании/объекта, если написано, иначе пусто","note":"адрес, срок, телефон и прочее, если есть, иначе пусто","unreadable":"что не удалось прочитать, иначе пусто"}
Правила:
- одна позиция заявки = одна строка; заголовки, подписи и итоги не выписывай;
- в "q" раскрой сокращения и жаргон: ППР/PPR → полипропилен, PEX/сшивка → сшитый полиэтилен, пресс → пресс-фитинг, НР/ВР → наружная/внутренняя резьба, ам. → американка, кран шар. → кран шаровой; диаметры пиши цифрами (20, 25*3.5, 3/4", DN50);
- количество — число; если не указано, 1; «бухта», «уп.» оставь в unit;
- не угадывай неразборчивое: такую строку выпиши как есть в raw, а в "unreadable" коротко скажи, что непонятно.
Для спецификации:
- бери колонки «Наименование и техническая характеристика», «Тип, марка», «Ед. изм.», «Кол.»; номер позиции, код, завод, массу и примечание в raw не пиши;
- раздел "sec": ОВ — отопление, теплоснабжение, ИТП (системы Т1, Т2, Т11, О), ВК — водопровод и канализация (В1, В2, Т3, Т4, К1, К2), ВН — вентиляция и кондиционирование (П, В, ПВ, К); определяй по заголовкам и шифру листа; заголовок раздела строкой не выписывай, но применяй к строкам ниже;
- строки «Трубы…», «Фитинги…» без количества — это заголовки групп: добавляй их слова в "q" следующих строк, сами не выписывай;
- количество в метрах для труб, в штуках для остального; если указано «по месту», ставь 1 и допиши «по месту» в raw.${hint ? `
Предыдущая часть документа закончилась в разделе: ${hint}.` : ''}`;
  const content = [{ type: 'text', text: text.trim() ? 'Текст заявки:\n' + text : 'Прочитай заявку на фото.' }, ...images.map(url => ({ type: 'image_url', image_url: { url } }))];
  let parsed;
  if (pre.length) parsed = { lines: pre };
  else try {
    const { text: out } = await openrouter([{ role: 'system', content: read }, { role: 'user', content }], 8000);
    const m = out.match(/\{[\s\S]*\}/);
    parsed = m ? JSON.parse(m[0]) : null;
  } catch (e) {
    if (e.upstream) return res.status(502).json({ error: e.message });
    parsed = null;
  }
  if (!parsed || !Array.isArray(parsed.lines)) return res.status(502).json({ error: 'ИИ не смог прочитать заявку. Попробуйте фото чётче или вставьте текст.' });
  const lines = parsed.lines.slice(0, 150).map(l => ({ raw: String(l?.raw || '').slice(0, 200), q: String(l?.q || l?.raw || '').slice(0, 200), qty: Math.max(0, Number(String(l?.qty).replace(/\s/g, '').replace(',', '.')) || 1), unit: String(l?.unit || '').slice(0, 12), sec: ['ОВ', 'ВК', 'ВН'].includes(l?.sec) ? l.sec : '', sys: String(l?.sys || '').slice(0, 12) })).filter(l => l.raw || l.q);
  // rarer words weigh more: «латунь» is everywhere, «коллектор» is telling
  const df = {};
  for (const p of products) { p._t = [...new Set(TOK(`${p.name} ${p.size || ''} ${p.sku || ''}`))]; for (const t of p._t) df[t] = (df[t] || 0) + 1; }
  const N = products.length || 1;
  for (const p of products) { p._w = {}; for (const t of p._t) p._w[t] = 1 + Math.log(N / df[t]); }
  const cands = lines.map(l => shortlist(products, l.q + ' ' + l.raw, lines.length > 60 ? 8 : 12));
  let picks = [];
  if (cands.some(c => c.length)) {
    const list = lines.map((l, i) => `#${i} «${l.raw}» (${l.q})\n` + (cands[i].length ? cands[i].map(p => `  ${p.id}: ${p.name}${p.size && !p.name.includes(p.size) ? ' | ' + p.size : ''} [${p.unit || 'шт'}]`).join('\n') : '  — кандидатов нет')).join('\n');
    try {
      const { text: out } = await openrouter([{ role: 'system', content: `Сопоставь строки заявки с товарами каталога. Для каждой строки выбери id одного кандидата, который точно соответствует (тип, материал, диаметр/размер, резьба). Если подходящего нет или размер не совпадает — пустая строка. sure=true только если совпадает и тип, и размер.
Верни ТОЛЬКО JSON-массив: [{"i":номер,"id":"id или пусто","sure":true|false}]` }, { role: 'user', content: list }], 4000);
      const m = out.match(/\[[\s\S]*\]/);
      picks = m ? JSON.parse(m[0]) : [];
    } catch { picks = []; }
  }
  const byI = new Map((Array.isArray(picks) ? picks : []).map(p => [Number(p?.i), p]));
  const result = lines.map((l, i) => {
    const pk = byI.get(i), ids = cands[i].map(p => p.id);
    const pid = pk && ids.includes(pk.id) ? pk.id : '';
    return { raw: l.raw, q: l.q, qty: l.qty, unit: l.unit, sec: l.sec, sys: l.sys, pid, sure: !!(pid && pk.sure), cands: (pid ? [pid, ...ids.filter(x => x !== pid)] : ids).slice(0, 8) };
  });
  const cq = String(parsed.client || '').trim().toLowerCase();
  const client = cq.length > 2 ? (clients || []).find(c => [c.company, c.name].some(n => n && (n.toLowerCase().includes(cq) || cq.includes(n.toLowerCase())))) : null;
  return res.status(200).json({ lines: result, client: String(parsed.client || '').slice(0, 120), clientId: client?.id || '', note: String(parsed.note || '').slice(0, 500), unreadable: String(parsed.unreadable || '').slice(0, 300) });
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
  const site = MONT.includes(role);
  const [objects, works, crews, acts, work_logs] = site ? await Promise.all([
    sb('/rest/v1/objects?select=id,title,client_id,address,foreman_id,crew_id,stage,start_date,end_date,next_step,next_date,materials,works,est_status,paid&order=created_at.desc&limit=200', token).catch(() => []),
    sb('/rest/v1/works?select=id,name,unit,price,rate&limit=500', token).catch(() => []),
    sb('/rest/v1/crews?select=id,name,lead&limit=100', token).catch(() => []),
    sb('/rest/v1/acts?select=object_id,no,status,total,created_at&limit=500', token).catch(() => []),
    sb('/rest/v1/work_logs?select=object_id,wid,qty,date&limit=3000', token).catch(() => []),
  ]) : [[], [], [], [], []];
  // tenders are read with the user's token, so each one sees only their own direction
  const tenders = TROLES.includes(role) ? await sb('/rest/v1/tenders?select=*&order=created_at.desc&limit=300', token).catch(() => []) : [];
  const tw = !site && tenders.length ? await sb('/rest/v1/works?select=id,name,unit,price,rate&limit=500', token).catch(() => []) : [];
  // warehouse roles cannot read purchase prices: keep them out of the assistant too
  const seesCost = ['admin', 'head', 'manager', 'mhead', 'estimator', 'tender_head', 'tender'].includes(role);
  const cost = Object.fromEntries((costs || []).map(c => [c.product_id, +c.cost]));
  for (const p of products) p.cost = seesCost ? (cost[p.id] || Math.round((+p.price_dealer || 0) * 85) / 100) : '—';
  return { role, data: { managers, products, clients, deals, activities, objects, works: site ? works : tw, crews, acts, work_logs, tenders } };
}

const BASE = `Ты помощник сотрудников в CRM оптовой торговли сантехникой и монтажа инженерных систем. Отвечай по-русски, коротко и по делу.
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
  if (body?.mode === 'read_order') return readOrder(req, res, token, body);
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
  const rates = MONT.includes(role) || role === 'tender' || role === 'tender_head';
  if (body?.mode === 'day_plan' && ['tender_head', 'tender'].includes(role)) {
    data.deals = []; data.clients = []; data.activities = [];
    const hints = (Array.isArray(body.hints) ? body.hints : []).slice(0, 60).map(h => '- ' + String(h).slice(0, 300)).join('\n');
    const system = `${BASE}\n${who}\n${guideFor(role)}\n\n=== ДАННЫЕ CRM ===\n${context(data, currency, { noProducts: true, rates })}`;
    messages = [{ role: 'system', content: system }, { role: 'user', content:
`Составь план на сегодня по тендерам для роли «${RN[role]}».
Сигналы, которые CRM нашла автоматически:
${hints || '- нет'}

Формат: не больше 10 пунктов по важности (сначала ближайшие сроки подачи и неготовые документы, сроки вопросов, потом просроченные шаги, итоги и возврат обеспечения).
Для каждого пункта: **тендер** — что сделать сегодня и зачем (одна строка).
В конце одной строкой: что отметить в CRM.` }];
    maxTokens = 1800;
  } else if (body?.mode === 'day_plan' && ['mhead', 'estimator', 'foreman'].includes(role)) {
    // montage staff: a foreman gets only own objects
    if (role === 'foreman' && meStaff) data.objects = data.objects.filter(o => o.foreman_id === meStaff.id);
    const ids = new Set(data.objects.map(o => o.id)), cl = new Set(data.objects.map(o => o.client_id));
    data.deals = data.deals.filter(d => ids.has(d.object_id));
    data.clients = data.clients.filter(c => cl.has(c.id));
    data.activities = [];
    const hints = (Array.isArray(body.hints) ? body.hints : []).slice(0, 60).map(h => '- ' + String(h).slice(0, 300)).join('\n');
    const system = `${BASE}\n${who}\n${guideFor(role)}\n\n=== ДАННЫЕ CRM ===\n${context(data, currency, { noProducts: true, rates })}`;
    messages = [{ role: 'system', content: system }, { role: 'user', content:
`Составь план на сегодня по объектам монтажа для роли «${RN[role]}».
Сигналы, которые CRM нашла автоматически:
${hints || '- нет'}

Формат: не больше 10 пунктов по важности (сначала деньги и сроки: неоплаченные и неподписанные акты, просроченные шаги и сроки сдачи, перерасход, объекты без движения; потом сметы и заказы материалов).
Для каждого пункта: **объект** — что сделать и зачем (одна строка); если нужен звонок заказчику — готовая фраза (1–2 предложения).
В конце одной строкой: что отметить в CRM в конце дня.` }];
    maxTokens = 2000;
  } else if (body?.mode === 'day_plan') {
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
    const system = `${BASE}\n${who}\n\n=== ИНСТРУКЦИЯ ДЛЯ РОЛИ ===\n${guideFor(role)}\n\n=== ДАННЫЕ CRM ===\n${context(data, currency, { rates })}`;
    messages = [{ role: 'system', content: system }, ...chat];
  }

  try {
    const { text: reply, model } = await openrouter(messages, maxTokens);
    return res.status(200).json({ reply, model });
  } catch (e) {
    return res.status(502).json({ error: e.upstream ? e.message : 'OpenRouter не ответил, попробуйте ещё раз.' });
  }
}
