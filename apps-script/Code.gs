/**
 * nagara.barcelona — сервер квиза в Google Apps Script.
 * Делает три вещи:
 *  1) отдаёт квизу занятые часы из календаря «nagara туры» (GET);
 *  2) после оплаты картой (Stripe) проверяет платёж, ставит тур в календарь и шлёт Андрею WhatsApp (POST type=paid);
 *  3) при оплате переводом ставит «ДЕРЖУ» на 24 часа и шлёт WhatsApp (POST type=lead);
 *  4) каждую заявку и оплату записывает строкой в Google Таблицу «nagara клиенты» (база контактов);
 *  5) пишет шаги квиза в лист «Воронка» той же таблицы (аналитика, POST type=step);
 *  6) каждое уведомление шлёт в Telegram-бот (с кнопкой «Подтвердить клиенту») и дублирует письмом.
 *
 * Свойства скрипта (Project Settings → Script properties):
 *   WA_PHONE       номер Андрея для уведомлений, без плюса (306984563136)
 *   CALLMEBOT_KEY  ключ CallMeBot для WhatsApp (необязательно)
 *   TG_TOKEN       токен Telegram-бота от @BotFather: пуши Андрею с кнопкой «Подтвердить клиенту»
 *   TG_CHAT        id чата с Андреем; заполняется сам функцией tgSetup() после того, как Андрей нажал Start у бота
 *   STRIPE_KEY     ограниченный ключ Stripe (rk_live_…), право: Checkout Sessions — Read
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
const STEPS_ORDER = ['intro', 'who', 'been', 'life', 'tours', 'date', 'pay', 'pay_click', 'paid', 'alt_click', 'alt_sent'];
function funnel_() {
  const ss = sheet_().getParent();
  let sh = ss.getSheetByName('Воронка');
  if (!sh) {
    sh = ss.insertSheet('Воронка');
    sh.appendRow(['Когда', 'Посетитель', 'Шаг', 'Сегмент', 'Источник']);
    sh.setFrozenRows(1);
    const sum = ss.insertSheet('Сводка');
    sum.appendRow(['Шаг', 'Посетителей', '% от начала']);
    STEPS_ORDER.forEach((st, i) => sum.appendRow([st,
      '=IFERROR(COUNTUNIQUE(FILTER(Воронка!B:B, Воронка!C:C="' + st + '")), 0)',
      '=IF($B$2=0, "", B' + (i + 2) + '/$B$2)']));
    sum.getRange('C2:C' + (STEPS_ORDER.length + 1)).setNumberFormat('0%');
    sum.setFrozenRows(1);
  }
  return sh;
}
function step_(b) {
  if (!b.step) return {ok: false};
  try {
    funnel_().appendRow([Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'), String(b.sid || '').slice(0, 12),
      String(b.step).slice(0, 40), String(b.seg || '').slice(0, 40), String(b.src || '').slice(0, 80)]);
  } catch (err) { Logger.log('Воронка: ' + err); }
  return {ok: true};
}

function contact_(b, status, method) {
  try {
    sheet_().appendRow([Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm'), status, b.name || '', "'" + (b.phone || ''),
      b.tour || '', b.date || '', b.tm || '', b.n || '', b.total || '', b.dep || '', method || '',
      b.seg || '', b.src || '', b.ref || '', confirmLink_(b), '']);
  } catch (err) { Logger.log('Таблица: ' + err); }
}

function stripePaid_(ref) {
  const key = prop_('STRIPE_KEY'); if (!key) return null; // не проверено
  const since = Math.floor(Date.now() / 1000) - 3 * 86400;
  const r = UrlFetchApp.fetch('https://api.stripe.com/v1/checkout/sessions?limit=100&created[gte]=' + since,
    {headers: {Authorization: 'Bearer ' + key}, muteHttpExceptions: true});
  if (r.getResponseCode() !== 200) return null;
  return JSON.parse(r.getContentText()).data.some(s => s.client_reference_id === ref && s.payment_status === 'paid');
}

function paid_(b) {
  if (!b.ref || exists_(b)) return {ok: true, dup: true};
  const ok = stripePaid_(b.ref);
  if (ok === false) { contact_(b, '⚠️ Платёж не найден', 'карта (Stripe)'); notify_('⚠️ Квиз: кто-то открыл экран оплаты, но платёж в Stripe не найден.\n' + desc_(b, ''), confirmLink_(b)); return {ok: false}; }
  const s = start_(b), f = new Date(s.getTime() + (b.dur || 150) * 60000);
  const mark = ok ? '✅' : '❓ проверить оплату';
  cal_().createEvent(mark + ' ' + b.tour + ' · ' + b.name + ' · ' + b.n + ' чел', s, f,
    {description: desc_(b, ok ? 'Оплачено картой (Stripe)' : 'Оплата не проверена: нет STRIPE_KEY')});
  contact_(b, ok ? '✅ Оплачено' : '❓ Проверить оплату', 'карта (Stripe)');
  notify_('💳 Новая бронь, оплачено ' + b.dep + ' €\n' + desc_(b, ''), confirmLink_(b));
  return {ok: true};
}

function lead_(b) {
  if (!b.ref || exists_(b)) return {ok: true, dup: true};
  const s = start_(b), f = new Date(s.getTime() + (b.dur || 150) * 60000);
  cal_().createEvent('ДЕРЖУ 24 ч · ' + b.tour + ' · ' + b.name, s, f,
    {description: desc_(b, 'Ждём перевод (' + (b.method || 'перевод') + '). Если перевода нет за 24 ч, удалите событие.')});
  contact_(b, '🕓 Ждём перевод', b.method || 'перевод');
  notify_('🕓 Заявка на перевод: клиент сейчас пишет вам в WhatsApp\n' + desc_(b, ''), confirmLink_(b));
  return {ok: true};
}

function notify_(text, link) {
  tg_(link ? text.split('\nПодтвердить клиенту')[0] : text, link);
  try {
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'nagara: ' + text.split('\n')[0], text);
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

// Запустите один раз вручную: проверка календаря и WhatsApp
function test() {
  ScriptApp.requireScopes(ScriptApp.AuthMode.FULL, ['https://www.googleapis.com/auth/script.send_mail', 'https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/calendar']);
  Logger.log('Календарь: ' + cal_().getName());
  Logger.log('Таблица клиентов: ' + sheet_().getParent().getUrl());
  funnel_();
  notify_('Проверка: квиз nagara подключён ✅');
}
