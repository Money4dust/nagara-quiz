/**
 * nagara.barcelona — сервер квиза в Google Apps Script.
 * Делает три вещи:
 *  1) отдаёт квизу занятые часы из календаря «nagara туры» (GET);
 *  2) после оплаты картой (Stripe) проверяет платёж, ставит тур в календарь и шлёт Андрею WhatsApp (POST type=paid);
 *  3) при оплате переводом ставит «ДЕРЖУ» на 24 часа и шлёт WhatsApp (POST type=lead);
 *  4) каждую заявку и оплату записывает строкой в Google Таблицу «nagara клиенты» (база контактов);
 *  5) пишет шаги квиза в лист «Воронка» той же таблицы (аналитика, POST type=step);
 *  6) каждое уведомление шлёт Андрею письмом (с кнопкой «Написать клиенту в WhatsApp»), в Telegram — если настроен;
 *  7) после оплаты картой шлёт клиенту письмо «Бронь подтверждена» (почту берёт из Stripe, нужен STRIPE_KEY);
 *  8) принимает вебхук Stripe checkout.session.completed (тот же адрес веб-приложения): бронь оформляется,
 *     даже если клиент закрыл страницу после оплаты. Данные квиза приходят заранее (POST type=pend).
 *
 * Свойства скрипта (Project Settings → Script properties):
 *   WA_PHONE       номер Андрея для уведомлений, без плюса (306984563136)
 *   CALLMEBOT_KEY  ключ CallMeBot для WhatsApp (необязательно)
 *   TG_TOKEN       токен Telegram-бота от @BotFather: пуши Андрею с кнопкой «Подтвердить клиенту»
 *   TG_CHAT        id чата с Андреем; заполняется сам функцией tgSetup() после того, как Андрей нажал Start у бота
 *   STRIPE_KEY       ограниченный боевой ключ Stripe rk_live_…, право: Checkout Sessions — Read
 *   STRIPE_KEY_TEST  такой же ключ из песочницы Stripe rk_test_… (для тестовой версии квиза)
 * Квиз присылает env: 'test' или 'live'. Тестовые записи помечаются 🧪 и не попадают в «Сводку».
 *   SHEET_ID       таблица «nagara клиенты»; создаётся сама при первой заявке или при запуске test()
 * Часовой пояс проекта: Europe/Madrid.
 */
const CAL_NAME = 'nagara туры';
const TZ = 'Europe/Madrid';

function cal_() {
  return CalendarApp.getCalendarsByName(CAL_NAME)[0] || CalendarApp.getDefaultCalendar();
}
const day_ = d => Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
const min_ = d => { const [h, m] = Utilities.formatDate(d, TZ, 'HH:mm').split(':').map(Number); return h * 60 + m; };
const prop_ = k => PropertiesService.getScriptProperties().getProperty(k) || '';
// ключ Stripe для боя или песочницы
const skey_ = test => prop_(test ? 'STRIPE_KEY_TEST' : 'STRIPE_KEY');
const isTest_ = b => b && b.env === 'test';
const tmark_ = b => isTest_(b) ? '🧪 ТЕСТ ' : '';
const json_ = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);

// ===== 1. Занятость для квиза: {busy: {"2027-05-03": [[600, 750], ...]}} без имён и деталей =====
function doGet() {
  const now = new Date(), end = new Date(now.getTime() + 200 * 864e5), out = {};
  const push = (k, a, b) => (out[k] = out[k] || []).push([a, b]);
  cal_().getEvents(now, end).forEach(ev => {
    const s = ev.getStartTime(), f = ev.getEndTime();
    if (ev.isAllDayEvent()) {
      for (let d = new Date(s); d < f; d.setDate(d.getDate() + 1)) push(day_(d), 0, 1440);
      return;
    }
    for (let d = new Date(s); day_(d) <= day_(new Date(f.getTime() - 1)); d.setDate(d.getDate() + 1)) {
      const k = day_(d);
      push(k, k === day_(s) ? min_(s) : 0, k === day_(f) ? min_(f) : 1440);
    }
  });
  return json_({busy: out});
}

// ===== 2–3. Заявки из квиза =====
function doPost(e) {
  let b = {};
  try { b = JSON.parse(e.postData.contents); } catch (err) { return json_({ok: false}); }
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    if (b.object === 'event' && b.type === 'checkout.session.completed') return json_(hook_(b));
    if (b.type === 'pend') return json_(pend_(b));
    if (b.type === 'paid') return json_(paid_(b));
    if (b.type === 'lead') return json_(lead_(b));
    if (b.type === 'step') return json_(step_(b));
    return json_({ok: false});
  } finally { lock.releaseLock(); }
}

function start_(b) {
  const [y, m, d] = String(b.date).split('-').map(Number), [h, mi] = String(b.tm).split(':').map(Number);
  // время в календаре Андрея (Europe/Madrid): строим дату через строку с поясом
  const iso = Utilities.formatString('%04d-%02d-%02dT%02d:%02d:00', y, m, d, h, mi);
  const off = Utilities.formatDate(new Date(iso + 'Z'), TZ, 'XXX');
  return new Date(iso + off);
}
function exists_(b) {
  const s = start_(b), from = new Date(s.getTime() - 864e5), to = new Date(s.getTime() + 2 * 864e5);
  return cal_().getEvents(from, to).some(ev => (ev.getDescription() || '').indexOf('Код: ' + b.ref) >= 0);
}
function desc_(b, extra) {
  const c = confirmLink_(b);
  return [extra, 'Тур: ' + b.tour, 'Дата: ' + b.date + ' ' + b.tm, 'Человек: ' + b.n,
    'Стоимость: ' + b.total + ' €, предоплата: ' + b.dep + ' €', 'Имя: ' + b.name, 'WhatsApp: ' + b.phone,
    'Сегмент: ' + (b.seg || '-'), 'Источник: ' + (b.src || '-'), 'Код: ' + b.ref].concat(c ? ['', 'Подтвердить клиенту в WhatsApp: ' + c] : []).join('\n');
}

// Места встречи по турам (уточнить у Андрея)
const MEET = {
  'Гауди против всех': 'Plaça de Gaudí, у пруда напротив Саграды',
  'Готика, которой не было': 'Plaça Nova, у букв BARCELONA перед собором',
  'Каталония с гидом на машине': 'заберу вас от отеля'
};
// Ссылка «подтвердить клиенту»: открывает WhatsApp-чат с клиентом с готовым текстом
function confirmLink_(b) {
  let p = String(b.phone || '').replace(/\D/g, '');
  if (p.indexOf('00') === 0) p = p.slice(2);
  if (p.length < 8) return '';
  const [y, m, d] = String(b.date).split('-').map(Number);
  const dt = Utilities.formatDate(new Date(y, m - 1, d, 12), TZ, 'dd.MM.yyyy');
  const rest = Number(b.total) - Number(b.dep);
  const txt = ['Здравствуйте, ' + (b.name || '') + '! Это Андрей, nagara.barcelona.',
    'Вы внесли предоплату ' + b.dep + ' € и забронировали тур, спасибо!',
    '• ' + b.tour,
    '• ' + dt + ' в ' + b.tm,
    '• ' + b.n + ' чел.',
    '• Место встречи: ' + (MEET[b.tour] || 'пришлю накануне'),
    (rest > 0 ? 'Остаток ' + rest + ' € в день тура. ' : '') + 'Если будут вопросы, пишите сюда. До встречи!'].join('\n');
  return 'https://wa.me/' + p + '?text=' + encodeURIComponent(txt);
}

// ===== 4. База контактов: Google Таблица «nagara клиенты» =====
const HEAD = ['Когда', 'Статус', 'Имя', 'WhatsApp', 'Тур', 'Дата тура', 'Время', 'Человек', 'Стоимость €', 'Предоплата €',
  'Способ оплаты', 'Сегмент', 'Источник', 'Код', 'Написать клиенту', 'Заметки'];
function sheet_() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty('SHEET_ID'), ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (err) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create('nagara клиенты');
    const sh = ss.getSheets()[0];
    sh.setName('Клиенты');
    sh.appendRow(HEAD);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, HEAD.length).setFontWeight('bold');
    props.setProperty('SHEET_ID', ss.getId());
  }
  return ss.getSheets()[0];
}
// ===== 5. Воронка: каждый шаг квиза строкой; лист «Сводка» считает уникальных посетителей по шагам =====
const STEPS_ORDER = ['intro', 'who', 'been', 'life', 'tours', 'date', 'pay', 'pay_click', 'paid', 'paid_wa', 'alt_click', 'alt_sent'];
function funnel_() {
  const ss = sheet_().getParent();
  let sh = ss.getSheetByName('Воронка');
  if (!sh) {
    sh = ss.insertSheet('Воронка');
    sh.appendRow(['Когда', 'Посетитель', 'Шаг', 'Сегмент', 'Источник', 'Среда']);
    sh.setFrozenRows(1);
    summary_(ss);
  }
  if (sh.getRange(1, 6).getValue() !== 'Среда') sh.getRange(1, 6).setValue('Среда');
  return sh;
}
// Лист «Сводка»: уникальные посетители по шагам (пересоздаёт формулы)
function summary_(ss) {
  const sum = ss.getSheetByName('Сводка') || ss.insertSheet('Сводка');
  sum.clear();
  // в русской локали таблицы аргументы формул разделяются «;», в английской «,»
  const sep = /^en/.test(ss.getSpreadsheetLocale()) ? ',' : ';';
  sum.getRange(1, 1, 1, 3).setValues([['Шаг', 'Посетителей', '% от начала']]);
  STEPS_ORDER.forEach((st, i) => {
    const r = i + 2;
    sum.getRange(r, 1).setValue(st);
    sum.getRange(r, 2).setFormula('=IFERROR(ROWS(UNIQUE(FILTER(\'Воронка\'!B2:B' + sep + ' \'Воронка\'!C2:C="' + st + '"' + sep + ' \'Воронка\'!F2:F<>"test")))' + sep + ' 0)');
    sum.getRange(r, 3).setFormula('=IF($B$2=0' + sep + ' ""' + sep + ' B' + r + '/$B$2)');
  });
  sum.getRange('C2:C' + (STEPS_ORDER.length + 1)).setNumberFormat('0%');
  sum.setFrozenRows(1);
}
function step_(b) {
  if (!b.step) return {ok: false};
  try {
    funnel_().appendRow([Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'), String(b.sid || '').slice(0, 12),
      String(b.step).slice(0, 40), String(b.seg || '').slice(0, 40), String(b.src || '').slice(0, 80), isTest_(b) ? 'test' : 'live']);
  } catch (err) { Logger.log('Воронка: ' + err); }
  return {ok: true};
}

function contact_(b, status, method) {
  try {
    sheet_().appendRow([Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm'), tmark_(b) + status, b.name || '', "'" + (b.phone || ''),
      b.tour || '', b.date || '', b.tm || '', b.n || '', b.total || '', b.dep || '', method || '',
      b.seg || '', b.src || '', b.ref || '', confirmLink_(b), '']);
  } catch (err) { Logger.log('Таблица: ' + err); }
}

// Ищет оплату в Stripe по коду брони. null = ключа нет (не проверено), иначе {paid, email, name}
function stripeSession_(ref, test) {
  const key = skey_(test); if (!key) return null;
  const since = Math.floor(Date.now() / 1000) - 3 * 86400;
  const r = UrlFetchApp.fetch('https://api.stripe.com/v1/checkout/sessions?limit=100&created[gte]=' + since,
    {headers: {Authorization: 'Bearer ' + key}, muteHttpExceptions: true});
  if (r.getResponseCode() !== 200) { Logger.log('Stripe: ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 300)); return null; }
  const s = JSON.parse(r.getContentText()).data.filter(x => x.client_reference_id === ref)
    .sort((a, c) => (c.payment_status === 'paid') - (a.payment_status === 'paid'))[0];
  if (!s) return {paid: false, email: '', name: ''};
  const cd = s.customer_details || {};
  return {paid: s.payment_status === 'paid', email: cd.email || s.customer_email || '', name: cd.name || ''};
}

// Бронь, которую клиент собирается оплатить: держим 6 часов, чтобы вебхук Stripe знал имя, WhatsApp и сегмент
function pend_(b) {
  if (!b.ref) return {ok: false};
  CacheService.getScriptCache().put('bk_' + b.ref, JSON.stringify(b), 21600);
  return {ok: true};
}
// Туры по id из кода брони (как в квизе)
const TOURS = {gaudi: ['Гауди против всех', 150], gotika: ['Готика, которой не было', 150], oneday: ['Барселона за один день', 240],
  sunset: ['Барселона старых денег', 210], car: ['Каталония с гидом на машине', 600]};
// Вебхук Stripe checkout.session.completed: сессию перепроверяем по ключу, поэтому подделать оплату нельзя
function hook_(ev) {
  const id = ((ev.data || {}).object || {}).id, test = ev.livemode === false, key = skey_(test);
  if (!id || !key) return {ok: false};
  const r = UrlFetchApp.fetch('https://api.stripe.com/v1/checkout/sessions/' + encodeURIComponent(id), {headers: {Authorization: 'Bearer ' + key}, muteHttpExceptions: true});
  if (r.getResponseCode() !== 200) { Logger.log('Stripe hook: ' + r.getResponseCode()); return {ok: false}; }
  const s = JSON.parse(r.getContentText()), ref = s.client_reference_id || '';
  if (s.payment_status !== 'paid' || !ref) return {ok: true, skip: true};
  const cd = s.customer_details || {};
  let b = null; try { b = JSON.parse(CacheService.getScriptCache().get('bk_' + ref) || 'null'); } catch (err) {}
  if (!b) { // нет данных из квиза: собираем бронь из кода брони
    const [tid, date, hm, np] = ref.split('_'), t = TOURS[tid] || [tid, 150];
    b = {tour: t[0], dur: t[1], date: date, tm: String(hm).slice(0, 2) + ':' + String(hm).slice(2, 4), n: parseInt(np, 10) || 1,
      dep: Math.round((s.amount_total || 0) / 100), name: cd.name || '', phone: cd.phone || '', ref: ref, src: 'stripe'};
    b.total = b.dep * 2;
  }
  b.env = test ? 'test' : 'live';
  b.dep = Math.round((s.amount_total || 0) / 100) || b.dep;
  return paid_(b, {paid: true, email: cd.email || s.customer_email || '', name: cd.name || ''});
}

function paid_(b, known) {
  if (!b.ref || exists_(b)) return {ok: true, dup: true};
  const st = known || stripeSession_(b.ref, isTest_(b)), ok = st ? st.paid : null;
  if (st) b.email = st.email;
  if (ok === false) { contact_(b, '⚠️ Платёж не найден', 'карта (Stripe)'); notify_('⚠️ Квиз: кто-то открыл экран оплаты, но платёж в Stripe не найден.\n' + desc_(b, ''), confirmLink_(b), b); return {ok: false}; }
  const s = start_(b), f = new Date(s.getTime() + (b.dur || 150) * 60000);
  const mark = ok ? '✅' : '❓ проверить оплату';
  cal_().createEvent(tmark_(b) + mark + ' ' + b.tour + ' · ' + b.name + ' · ' + b.n + ' чел', s, f,
    {description: desc_(b, ok ? 'Оплачено картой (Stripe)' : 'Оплата не проверена: нет STRIPE_KEY')});
  contact_(b, ok ? '✅ Оплачено' : '❓ Проверить оплату', 'карта (Stripe)');
  notify_(tmark_(b) + '💳 Новая бронь, оплачено ' + b.dep + ' €\n' + desc_(b, ''), confirmLink_(b), b);
  if (b.email) clientMail_(b);
  return {ok: true};
}

// Письмо клиенту от имени Андрея: подтверждение брони + кнопка в WhatsApp
const esc_ = t => String(t == null ? '' : t).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
function dateRu_(b) {
  const [y, m, d] = String(b.date).split('-').map(Number);
  const M = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  return d + ' ' + M[m - 1] + ' ' + y;
}
const TOUR_IMG = {'Гауди против всех': 'gaudi', 'Готика, которой не было': 'gotika', 'Каталония с гидом на машине': 'car', 'Барселона за один день': 'oneday', 'Барселона старых денег': 'sunset'};
function clientMail_(b) {
  const rest = Number(b.total) - Number(b.dep), meet = MEET[b.tour] || 'пришлю в WhatsApp накануне';
  const phone = prop_('WA_PHONE');
  const waTxt = 'Здравствуйте, Андрей! Я забронировал(а) тур «' + b.tour + '» на ' + dateRu_(b) + ', ' + b.tm + '. Имя: ' + b.name + '. Код брони: ' + b.ref;
  const wa = 'https://wa.me/' + phone + '?text=' + encodeURIComponent(waTxt);
  const rows = [['Тур', b.tour], ['Дата', dateRu_(b)], ['Время', b.tm], ['Человек', b.n], ['Оплачено', b.dep + ' €'],
    ['Остаток', rest > 0 ? rest + ' € в день тура' : 'нет'], ['Место встречи', meet]];
  const text = ['Здравствуйте, ' + (b.name || '') + '!', '', 'Спасибо за предоплату! Жду вас на туре «' + b.tour + '» ' + dateRu_(b) + ' в ' + b.tm + '.', '']
    .concat(rows.map(r => r[0] + ': ' + r[1]))
    .concat(['', 'Напишите мне в WhatsApp, чтобы мы были на связи: +' + phone, '', 'До встречи в Барселоне!', 'Андрей, nagara.barcelona']).join('\n');
  const html =
    '<div style="background:#F4EDE3;padding:24px 12px;font-family:Helvetica,Arial,sans-serif;color:#1C2326">' +
    '<div style="max-width:520px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden">' +
    '<div style="padding:24px">' +
    '<div style="font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:#8a8178">Предоплата получена</div>' +
    '<h1 style="font-family:Georgia,serif;font-weight:normal;font-size:28px;margin:8px 0 12px">Спасибо, ' + esc_(b.name) + '!</h1>' +
    '<p style="font-size:15px;line-height:1.5;margin:0 0 16px">Жду вас на туре <b>«' + esc_(b.tour) + '»</b> ' + esc_(dateRu_(b)) + ' в ' + esc_(b.tm) + '.</p>' +
    '<table style="width:100%;border-collapse:collapse;font-size:14px">' + rows.slice(1).map(r =>
      '<tr><td style="padding:8px 0;border-top:1px solid #eee;color:#8a8178">' + esc_(r[0]) + '</td><td style="padding:8px 0;border-top:1px solid #eee;text-align:right">' + esc_(r[1]) + '</td></tr>').join('') + '</table>' +
    '<p style="font-size:15px;line-height:1.5;margin:20px 0 14px">Напишите мне в WhatsApp, чтобы мы были на связи. Там пришлю детали встречи и отвечу на вопросы.</p>' +
    '<a href="' + wa + '" style="display:block;text-align:center;background:#25D366;color:#fff;text-decoration:none;font-weight:bold;padding:14px;border-radius:10px">Написать Андрею в WhatsApp</a>' +
    '<p style="font-size:12px;line-height:1.5;color:#8a8178;margin:18px 0 0">Если планы изменятся, напишите мне. При отмене менее чем за 7 дней предоплата не возвращается, перенос возможен при свободных датах.</p>' +
    '<p style="font-size:15px;margin:18px 0 0">До встречи в Барселоне!<br>Андрей, <a href="https://instagram.com/nagara.barcelona" style="color:#B5532F">nagara.barcelona</a></p>' +
    '</div></div></div>';
  try {
    MailApp.sendEmail(b.email, 'Ваш тур ' + dateRu_(b) + ': ' + b.tour, text, {htmlBody: html, name: 'Андрей nagara.barcelona', replyTo: Session.getEffectiveUser().getEmail()});
  } catch (err) { Logger.log('Письмо клиенту: ' + err); }
  return html;
}

function lead_(b) {
  if (!b.ref || exists_(b)) return {ok: true, dup: true};
  const s = start_(b), f = new Date(s.getTime() + (b.dur || 150) * 60000);
  cal_().createEvent(tmark_(b) + 'ДЕРЖУ 24 ч · ' + b.tour + ' · ' + b.name, s, f,
    {description: desc_(b, 'Ждём перевод (' + (b.method || 'перевод') + '). Если перевода нет за 24 ч, удалите событие.')});
  contact_(b, '🕓 Ждём перевод', b.method || 'перевод');
  notify_(tmark_(b) + '🕓 Заявка на перевод: клиент сейчас пишет вам в WhatsApp\n' + desc_(b, ''), confirmLink_(b), b);
  return {ok: true};
}

function notify_(text, link, b) {
  tg_(link ? text.split('\nПодтвердить клиенту')[0] : text, link);
  try {
    const head = text.split('\n')[0], body = text.split('\nПодтвердить клиенту')[0] + (b && b.email ? '\nПочта клиента: ' + b.email : '');
    const html = '<div style="font-family:Arial,sans-serif;font-size:15px">' + esc_(body).replace(/\n/g, '<br>') +
      (link ? '<p><a href="' + link + '" style="display:inline-block;background:#25D366;color:#fff;text-decoration:none;padding:12px 20px;border-radius:6px">Написать клиенту в WhatsApp</a></p>' : '') + '</div>';
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'nagara: ' + head, body + (link ? '\n\nНаписать клиенту: ' + link : ''), {htmlBody: html, name: 'Квиз nagara'});
  } catch (err) { Logger.log('Почта: ' + err); }
  const phone = prop_('WA_PHONE'), key = prop_('CALLMEBOT_KEY');
  if (!phone || !key) return;
  UrlFetchApp.fetch('https://api.callmebot.com/whatsapp.php?phone=' + phone + '&text=' + encodeURIComponent(text) + '&apikey=' + key,
    {muteHttpExceptions: true});
}

// Telegram: сообщение Андрею, под ним кнопка, открывающая WhatsApp-чат с клиентом с готовым текстом
function tg_(text, link) {
  const token = prop_('TG_TOKEN'), chat = prop_('TG_CHAT');
  if (!token || !chat) return;
  const body = {chat_id: chat, text: text.slice(0, 4000), disable_web_page_preview: true};
  if (link) body.reply_markup = {inline_keyboard: [[{text: '✅ Подтвердить клиенту в WhatsApp', url: link}]]};
  try {
    UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage',
      {method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true});
  } catch (err) { Logger.log('Telegram: ' + err); }
}
// Запустите один раз после того, как нажали Start у бота: запомнит ваш чат и пришлёт проверку
function tgSetup() {
  const r = JSON.parse(UrlFetchApp.fetch('https://api.telegram.org/bot' + prop_('TG_TOKEN') + '/getUpdates', {muteHttpExceptions: true}).getContentText());
  const m = (r.result || []).map(u => u.message || u.my_chat_member).filter(Boolean).pop();
  if (!m) { Logger.log('Нет сообщений: откройте бота в Telegram, нажмите Start и запустите снова'); return; }
  PropertiesService.getScriptProperties().setProperty('TG_CHAT', String(m.chat.id));
  tg_('Готово ✅ Сюда будут приходить брони с квиза nagara.');
  Logger.log('TG_CHAT = ' + m.chat.id);
}

// Ручной запуск: оформить последнюю оплату из Stripe так, будто пришёл вебхук (если бронь уже есть, ничего не повторит)
function replayLastPaid(test) {
  const r = UrlFetchApp.fetch('https://api.stripe.com/v1/checkout/sessions?limit=10', {headers: {Authorization: 'Bearer ' + skey_(test === true)}, muteHttpExceptions: true});
  const s = (JSON.parse(r.getContentText()).data || []).filter(x => x.payment_status === 'paid')[0];
  if (!s) { Logger.log('Оплат нет'); return; }
  Logger.log(s.client_reference_id + ' → ' + JSON.stringify(hook_({object: 'event', type: 'checkout.session.completed', livemode: s.livemode, data: {object: {id: s.id}}})));
}

// Запустите один раз вручную: проверка календаря и WhatsApp
function test() {
  ScriptApp.requireScopes(ScriptApp.AuthMode.FULL, ['https://www.googleapis.com/auth/script.send_mail', 'https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/calendar']);
  Logger.log('Календарь: ' + cal_().getName());
  Logger.log('Таблица клиентов: ' + sheet_().getParent().getUrl());
  summary_(funnel_().getParent());
  Logger.log('Stripe бой: ' + JSON.stringify(stripeSession_('проверка', false)));
  Logger.log('Stripe тест: ' + JSON.stringify(stripeSession_('проверка', true)));
  notify_('Проверка: квиз nagara подключён ✅');
}
