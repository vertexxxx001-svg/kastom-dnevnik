// Кастом дневник: сервер-посредник для «Сетевого Города». Без зависимостей, нужен Node.js 18+
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
// Настройки можно передать через переменные окружения хостинга.
// config.json остаётся необязательным вариантом для локального запуска.
let fileCfg = {};
try { fileCfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); }
catch (e) { /* На облачном хостинге config.json не требуется. */ }
const cfg = {
  baseUrl: process.env.SGO_URL || fileCfg.baseUrl || '',
  school: process.env.SGO_SCHOOL || fileCfg.school || '',
  login: process.env.SGO_LOGIN || fileCfg.login || '',
  password: process.env.SGO_PASSWORD || fileCfg.password || '',
  accessKey: process.env.ACCESS_KEY || fileCfg.accessKey || '',
  port: Number(process.env.PORT || fileCfg.port || 3000)
};
const missing = ['baseUrl', 'school', 'login', 'password', 'accessKey'].filter(k => !cfg[k]);
if (missing.length) {
  console.error('Не заданы обязательные настройки: ' + missing.join(', ') + '. Добавь их в Secrets / Environment Variables хостинга.');
  process.exit(1);
}
const SITE = cfg.baseUrl.replace(/\/+$/, '') + '/', BASE = SITE + 'webapi/';
let jar = {}, AT = '', STUDENT = 0, YEAR = 0, HWTYPES = null, cache = null, cacheAt = 0;

const md5 = b => crypto.createHash('md5').update(b).digest('hex');
function cp1251(s) { return Buffer.from([...s].map(c => { const n = c.charCodeAt(0); if (n < 128) return n; if (n >= 0x410 && n <= 0x44f) return n - 0x410 + 0xC0; if (n === 0x401) return 0xA8; if (n === 0x451) return 0xB8; return n < 256 ? n : 63; })); }
const iso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');

async function req(p, { method = 'GET', body, headers = {} } = {}) {
  const h = { 'User-Agent': 'Mozilla/5.0', Referer: SITE, ...headers };
  if (Object.keys(jar).length) h.Cookie = Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
  if (AT) h.at = AT;
  if (body && typeof body !== 'string') { body = new URLSearchParams(body).toString(); h['Content-Type'] = 'application/x-www-form-urlencoded'; }
  const r = await fetch(BASE + p, { method, body, headers: h, redirect: 'manual' });
  (r.headers.getSetCookie ? r.headers.getSetCookie() : []).forEach(c => { const kv = c.split(';')[0], i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); });
  return r;
}
async function login() {
  jar = {}; AT = '';
  await req('logindata');
  const meta = await (await req('auth/getdata', { method: 'POST' })).json();
  const salt = meta.salt; delete meta.salt;
  const schools = await (await req('addresses/schools')).json();
  const want = cfg.school.toLowerCase();
  const s = schools.find(x => x.name === cfg.school) || schools.find(x => x.name.toLowerCase().includes(want));
  if (!s) throw new Error('Школа «' + cfg.school + '» не найдена. Впиши название точно так, как в списке при входе.');
  const pw2 = md5(Buffer.concat([Buffer.from(salt), Buffer.from(md5(cp1251(cfg.password)))]));
  const pw = pw2.slice(0, cfg.password.length);
  const r = await req('login', { method: 'POST', body: { loginType: 1, cid: s.countryId, sid: s.stateId, pid: s.municipalityDistrictId, cn: s.cityId, sft: 2, scid: s.id, un: cfg.login, pw, pw2, ...meta } });
  const a = await r.json().catch(() => ({}));
  if (!a.at) throw new Error('Не удалось войти в Сетевой Город: ' + (a.message || 'проверь логин и пароль'));
  AT = a.at;
  const init = await (await req('student/diary/init')).json();
  STUDENT = init.students[init.currentStudentId].studentId;
  YEAR = (await (await req('years/current')).json()).id;
  try { const t = await (await req('grade/assignment/types?all=false')).json(); HWTYPES = t.filter(x => /домашн/i.test(x.name || '')).map(x => x.id); } catch (e) { }
  if (!HWTYPES || !HWTYPES.length) HWTYPES = [3];
}
async function api(p) {
  if (!AT) await login();
  let r = await req(p);
  if (r.status === 401 || r.status === 302) { await login(); r = await req(p); }
  if (!r.ok) throw new Error('Сетевой Город ответил ошибкой ' + r.status);
  return r.json();
}
const ru = s => { const d = new Date(s); return String(d.getDate()).padStart(2, '0') + '.' + String(d.getMonth() + 1).padStart(2, '0'); };

async function sync() {
  if (cache && Date.now() - cacheAt < 5 * 60 * 1000) return cache;
  const now = new Date(), mon = new Date(now); mon.setHours(0, 0, 0, 0); mon.setDate(mon.getDate() - ((mon.getDay() + 6) % 7));
  const starts = []; for (let w = -6; w <= 1; w++) { const d = new Date(mon); d.setDate(d.getDate() + 7 * w); starts.push(d); }
  if (!AT) await login();
  const weeks = [];
  for (const st of starts) {
    const en = new Date(st); en.setDate(en.getDate() + 6);
    weeks.push(await api('student/diary?' + new URLSearchParams({ studentId: STUDENT, yearId: YEAR, weekStart: iso(st), weekEnd: iso(en) })));
  }
  const les = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] }, hw = [], gr = [], seenG = new Set(), seenH = new Set();
  const limit = new Date(now); limit.setDate(limit.getDate() - 7);
  weeks.forEach((wk, wi) => (wk.weekDays || []).forEach(day => {
    const dt = new Date(day.date), dow = dt.getDay();
    (day.lessons || []).forEach(l => {
      if (wi === 6 && les[dow]) les[dow].push({ s: l.subjectName, r: l.room || '—', a: l.startTime, b: l.endTime });
      (l.assignments || []).forEach(a => {
        if (a.mark && a.mark.mark && !seenG.has(a.id)) { seenG.add(a.id); gr.push({ s: l.subjectName, m: a.mark.mark, d: day.date }); }
        if (HWTYPES.includes(a.typeId) && a.assignmentName && !seenH.has(a.id) && dt >= limit) { seenH.add(a.id); hw.push({ id: 'sgo' + a.id, s: l.subjectName, t: a.assignmentName, w: a.dueDate ? ru(a.dueDate) : ru(day.date) }); }
      });
    });
  }));
  gr.sort((a, b) => new Date(a.d) - new Date(b.d));
  cache = { les, hw, gr, at: Date.now() }; cacheAt = Date.now();
  return cache;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
http.createServer(async (rq, rs) => {
  const url = new URL(rq.url, 'http://x');
  if (url.pathname === '/api/sync') {
    rs.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (cfg.accessKey && rq.headers['x-key'] !== cfg.accessKey) { rs.statusCode = 401; return rs.end('{"error":"Нужен ключ доступа"}'); }
    try { rs.end(JSON.stringify(await sync())); }
    catch (e) { console.error(e.message); AT = ''; rs.statusCode = 502; rs.end(JSON.stringify({ error: e.message })); }
    return;
  }
  const f = path.join(__dirname, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[\/\\])+/, ''));
  if (!f.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { rs.statusCode = 404; return rs.end('Not found'); }
  rs.setHeader('Content-Type', TYPES[path.extname(f)] || 'application/octet-stream'); fs.createReadStream(f).pipe(rs);
}).listen(cfg.port, '0.0.0.0', () => console.log('Дневник запущен на порту ' + cfg.port));
