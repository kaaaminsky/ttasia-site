// TT Asia — ttasia.rs on Cloudflare Workers.
//
// Serves the site's files (this repository's root, less what .assetsignore leaves out) and counts its visitors. Each page,
// as it opens, sends /api/hit; while it is read it sends /api/seen how long it has been looked at and what was done on it:
// the menu opened, «Заказать доставку» (the link to the Wolt Storefront), «Как добраться» (Google Maps), Instagram. Every
// evening at 22:00 Belgrade time the team's Telegram group gets a summary of the past day.
//
// The bot's token and the group's number live only in Cloudflare, as secrets of this worker (Settings → Variables and
// Secrets): TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID. Nothing secret is in this code or in the pages.
//
// Built on the counter of foodsolutions.rs (kaaaminsky/foodsolutions, worker unchanged since 7623ab4), without its forms,
// its pages and its blocks: ttasia.rs is one page in eight languages, and orders are placed in Wolt, where the site cannot
// see them; the summary counts who tapped «Заказать доставку».
//
// Nothing about the person is kept: a visitor is told from another by a hash of their address and browser mixed with a
// random salt that is thrown away at each summary, so a visitor cannot be followed from one day to the next, and the day's
// rows are deleted once its summary has gone. No cookies; the opening's name lives only while the page is open. A device
// opened once with ?notrack is left out of the count from then on (the team's own phones and computers); ?track brings it
// back.

import { DurableObject } from 'cloudflare:workers';

const HOST = 'ttasia.rs';
const LANGS = { sr: 'SR', ru: 'RU', en: 'EN', de: 'DE', fr: 'FR', tr: 'TR', zh: 'ZH', he: 'HE' };
const PAGES = new Set(['/', '/index.html']); // the site's one page; anything else (the 404 page, the files) is not counted

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // one address for the site: https, without www
    if (url.hostname === 'www.' + HOST || (url.protocol === 'http:' && url.hostname === HOST)) {
      url.hostname = HOST;
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname === '/api/hit') return hit(request, env, url, ctx);
    if (url.pathname === '/api/seen') return seen(request, env, url, ctx);
    if (url.pathname === '/api/telegram-chats') return chats(env);
    if (url.pathname.startsWith('/api/')) return new Response(null, { status: 404 });
    return env.ASSETS.fetch(request);
  },
  // The evening summary has no cron trigger: the free plan allows five per account, and the other sites have taken
  // them. The counter (Stats, below) sets itself an alarm for 22:00 Belgrade time and sends the summary when it rings.
};

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// only the site's own pages send to /api/…
function sameSite(request, url) {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try { return new URL(origin).hostname === url.hostname; } catch (err) { return false; }
}

async function telegram(env, method, body, again = true) {
  if (!env.TELEGRAM_BOT_TOKEN || (method === 'sendMessage' && !env.TELEGRAM_CHAT_ID)) {
    console.error('telegram: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set');
    return null;
  }
  const base = env.TELEGRAM_API || 'https://api.telegram.org';
  try {
    const r = await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => null);
    // a group Telegram has made a supergroup (as it does when, say, its history is opened to new members) gets a new
    // number: the message goes to it, and the log says to put that number into TELEGRAM_CHAT_ID
    const moved = j && !j.ok && j.parameters && j.parameters.migrate_to_chat_id;
    if (moved && again && body.chat_id !== undefined) {
      console.error(`telegram: the chat is now ${moved}, put this number into TELEGRAM_CHAT_ID`);
      return telegram(env, method, { ...body, chat_id: moved }, false);
    }
    if (!j || !j.ok) {
      console.error(`telegram ${method}: ${(j && j.description) || r.status}`);
      return null;
    }
    return j;
  } catch (err) {
    console.error(`telegram ${method}: ${err}`);
    return null;
  }
}

// a helper for setting up, and only until it is done: the chats the bot has been added to, by name and number, so that
// the number can be put into TELEGRAM_CHAT_ID. Once that secret is set, it answers nothing
async function chats(env) {
  if (env.TELEGRAM_CHAT_ID || !env.TELEGRAM_BOT_TOKEN) return json({ ok: false, error: 'not available' }, 404);
  const j = await telegram(env, 'getUpdates', { allowed_updates: ['message', 'my_chat_member'] });
  if (!j) return json({ ok: false, error: 'telegram' }, 502);
  const seenChats = {}, gone = {};
  for (const u of j.result) {
    const m = u.message || u.my_chat_member || {};
    const c = m.chat;
    if (!c) continue;
    seenChats[c.id] = c.title || [c.first_name, c.last_name].filter(Boolean).join(' ') || c.username || '';
    // left out: a chat the bot is no longer in, and a group's old number once it has become a supergroup
    if (u.my_chat_member) gone[c.id] = ['left', 'kicked'].includes((m.new_chat_member || {}).status);
    if (m.migrate_to_chat_id) gone[c.id] = true;
    if (m.migrate_from_chat_id) gone[m.migrate_from_chat_id] = true;
  }
  const list = Object.entries(seenChats).filter(([id]) => !gone[id]).map(([id, name]) => ({ id: Number(id), name }));
  return json({ ok: true, chats: list });
}

// ---------- visitors and the evening summary ----------

// where a visitor came from, by the site that sent them
const SOURCES = [
  [/(^|\.)google\./, 'google'], [/(^|\.)bing\.com$/, 'bing'], [/(^|\.)yandex\./, 'yandex'],
  [/(^|\.)duckduckgo\.com$/, 'duckduckgo'], [/(^|\.)instagram\.com$/, 'instagram'],
  [/(^|\.)facebook\.com$|(^|\.)fb\.com$/, 'facebook'], [/(^|\.)t\.me$|(^|\.)telegram\.(org|me)$/, 'telegram'],
  [/(^|\.)whatsapp\.(com|net)$/, 'whatsapp'], [/(^|\.)linkedin\.com$|(^|\.)lnkd\.in$/, 'linkedin'],
  [/(^|\.)chatgpt\.com$|(^|\.)openai\.com$/, 'chatgpt'], [/(^|\.)wolt\.com$|(^|\.)order\.site$/, 'wolt'],
];
const SOURCE_NAMES = {
  direct: 'напрямую', google: 'Google', bing: 'Bing', yandex: 'Яндекс', duckduckgo: 'DuckDuckGo', instagram: 'Instagram',
  facebook: 'Facebook', telegram: 'Telegram', whatsapp: 'WhatsApp', linkedin: 'LinkedIn', chatgpt: 'ChatGPT',
  messenger: 'Messenger', 'audience network': 'Audience Network', wolt: 'Wolt',
};
// Instagram and Facebook tag the links themselves, in their own short names: utm_source=ig|fb|msg|an, with
// utm_medium=paid on an ad and utm_content=link_in_bio on the link in a profile
const TAGS = { ig: 'instagram', fb: 'facebook', msg: 'messenger', an: 'audience network' };
const sourceName = (key) => {
  const [base, kind] = String(key).split('|');
  return esc(SOURCE_NAMES[base] || base) + (kind === 'ads' ? ', реклама' : kind === 'bio' ? ', профиль' : '');
};
// what a visitor did on the page, as bits: opened the menu, tapped «Заказать доставку», «Как добраться», Instagram
const DID = { menu: 1, order: 2, route: 4, instagram: 8 };
const VIEW = /^[0-9a-f]{16}$/; // the name a page gives its own opening, so that what follows can be added to it
const MAX_SECS = 1800; // a page left open is not half an hour of reading: the time of one opening stops here
const MAX_NOTES = 60; // messages about one opening, at most
const PER_VISITOR = 200; // page views of one visitor counted within one summary, at most
// search engines, test tools and the fetchers of link previews are not visitors
const MACHINES = /googlebot|google-inspectiontool|adsbot|mediapartners|bingbot|yandex(bot|images|metrika)|applebot|duckduckbot|baiduspider|slurp|petalbot|semrush|ahrefs|mj12bot|dotbot|crawler|spider|headlesschrome|lighthouse|pagespeed|prerender|phantomjs|puppeteer|playwright|selenium|facebookexternalhit|telegrambot|whatsapp\/|twitterbot|linkedinbot|slackbot|discordbot/i;

const stats = (env) => env.STATS.get(env.STATS.idFromName('site'));
const langOf = (x) => (Object.hasOwn(LANGS, String(x || '')) ? String(x) : '');

async function hit(request, env, url, ctx) {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  if (!sameSite(request, url)) return new Response(null, { status: 403 });
  const raw = await request.text();
  if (raw.length > 2000) return new Response(null, { status: 413 });
  let d = null;
  try { d = JSON.parse(raw); } catch (err) { d = null; }
  const ua = request.headers.get('User-Agent') || '';
  if (d && typeof d === 'object' && PAGES.has(String(d.p || '')) && env.STATS && !MACHINES.test(ua)) {
    const view = String(d.v || '');
    ctx.waitUntil(stats(env).hit({
      lang: langOf(d.l),
      source: arrived(String(d.r || ''), String(d.s || ''), url.hostname, String(d.m || ''), String(d.c || ''), d.g),
      view: VIEW.test(view) ? view : '',
      mobile: /Mobi|Android|iPhone|iPad/i.test(ua),
      ip: request.headers.get('CF-Connecting-IP') || '',
      ua,
    }).catch((err) => console.error(`stats: ${err}`)));
  }
  return new Response(null, { status: 204 });
}

// what a page tells as it is read: the seconds it has been looked at, what was done, and the language it is shown in
// now. Each message carries the whole state so far, so a lost one costs little
async function seen(request, env, url, ctx) {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  if (!sameSite(request, url)) return new Response(null, { status: 403 });
  const raw = await request.text();
  if (raw.length > 500) return new Response(null, { status: 413 });
  let d = null;
  try { d = JSON.parse(raw); } catch (err) { d = null; }
  const ua = request.headers.get('User-Agent') || '';
  const view = d && typeof d === 'object' ? String(d.v || '') : '';
  if (VIEW.test(view) && env.STATS && !MACHINES.test(ua)) {
    const num = (x, max) => Math.max(0, Math.min(max, Math.round(Number(x) || 0)));
    ctx.waitUntil(stats(env).seen({ view, secs: num(d.t, MAX_SECS), acts: num(d.a, 15), lang: langOf(d.l) })
      .catch((err) => console.error(`stats: ${err}`)));
  }
  return new Response(null, { status: 204 });
}

// a link's utm_source first, then the site the visitor came from; '' for a step from one page of the site to another.
// A tagged link also says what it is: an ad (utm_medium=paid…) or the link in a profile (utm_content=link_in_bio)
function source(referrer, utm, host, medium = '', content = '') {
  const clean = (x) => String(x).trim().toLowerCase().replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 40);
  const tag = clean(utm);
  if (tag) {
    const name = Object.hasOwn(TAGS, tag) ? TAGS[tag] : tag;
    if (/^(paid|cpc|ppc|cpm|ads?$)/.test(clean(medium))) return `${name}|ads`;
    if (clean(content) === 'link_in_bio') return `${name}|bio`;
    return name;
  }
  if (!referrer) return 'direct';
  let from = '';
  try { from = new URL(referrer).hostname.toLowerCase(); } catch (err) { return 'direct'; }
  if (from === host || from === 'www.' + host) return '';
  for (const [re, name] of SOURCES) if (re.test(from)) return name;
  return from.replace(/^www\./, '').slice(0, 60);
}

// a click on a Google ad is known by the click id Google adds to the link, even when the link carries no tags
function arrived(referrer, utm, host, medium, content, click) {
  return click && !String(utm).trim() ? 'google|ads' : source(referrer, utm, host, medium, content);
}

// a moment in Belgrade time, as parts (hour '00'–'23')
function belgrade(ms, parts) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Belgrade', hourCycle: 'h23', ...parts });
  return Object.fromEntries(f.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
}
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
function when(ms) {
  const p = belgrade(ms, { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  return { day: `${Number(p.day)} ${MONTHS[Number(p.month) - 1]}`, time: `${p.hour}:${p.minute}` };
}

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

export class Stats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // one row per opening of the page: when, the language shown, where the visitor came from, phone or not, the visitor
    // (a hash, see visitor()), the opening's name, the seconds it was looked at, what was done, and the messages about it
    this.sql.exec(`CREATE TABLE IF NOT EXISTS hits (t INTEGER NOT NULL, lang TEXT NOT NULL, source TEXT NOT NULL,
      mobile INTEGER NOT NULL, visitor TEXT NOT NULL, view TEXT NOT NULL DEFAULT '', secs INTEGER NOT NULL DEFAULT 0,
      acts INTEGER NOT NULL DEFAULT 0, n INTEGER NOT NULL DEFAULT 0)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS hits_t ON hits (t)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS hits_visitor ON hits (visitor, t)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS hits_view ON hits (view)');
    // one row per summary sent: the period and its totals, kept for comparing days (no visitor data in it)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS reports (t INTEGER PRIMARY KEY, since INTEGER NOT NULL,
      visitors INTEGER NOT NULL, views INTEGER NOT NULL, orders INTEGER NOT NULL, detail TEXT NOT NULL)`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  }

  get(k) {
    const rows = this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray();
    return rows.length ? rows[0].v : null;
  }

  set(k, v) {
    this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, String(v));
  }

  // the start of the period the next summary covers: the last summary, or the first thing ever counted
  since(now) {
    const s = this.get('since');
    if (s) return Number(s);
    this.set('since', now);
    return now;
  }

  async visitor(ip, ua) {
    let salt = this.get('salt');
    if (!salt) {
      salt = hex(crypto.getRandomValues(new Uint8Array(16)));
      this.set('salt', salt);
    }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}|${ip}|${ua}`));
    return hex(new Uint8Array(digest).slice(0, 8));
  }

  // ---- the evening alarm: set with the first opening of the page, then each summary sets the next one ----

  // the next 22:00 in Belgrade, at least a minute away (Belgrade is a whole number of hours off UTC, summer and winter,
  // so 22:00 there always falls on a full hour). STATS_EVERY, in seconds, is for testing on a computer only
  next(now) {
    if (this.env.STATS_EVERY) return now + Number(this.env.STATS_EVERY) * 1000;
    let t = Math.ceil((now + 60e3) / 3600e3) * 3600e3;
    for (let i = 0; i < 48 && belgrade(t, { hour: 'numeric' }).hour !== '22'; i++) t += 3600e3;
    return t;
  }

  async plan() {
    await this.ctx.storage.setAlarm(this.next(Date.now()));
  }

  async ensure() {
    if (this.planned) return;
    this.planned = true;
    if ((await this.ctx.storage.getAlarm()) === null) await this.plan();
  }

  async alarm() {
    try {
      await this.evening(Date.now());
    } catch (err) {
      console.error(`stats: the summary failed: ${err}`);
    }
    await this.plan();
  }

  async evening(now) {
    const report = this.report(now);
    if (!report) return;
    const sent = await telegram(this.env, 'sendMessage', {
      chat_id: this.env.TELEGRAM_CHAT_ID,
      text: report.text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
    // a summary that did not arrive is not lost: the next one covers its hours too
    if (sent) this.commit(now, report.totals);
    else console.error('stats: the summary did not reach Telegram, the next one will cover this period too');
  }

  async hit(h) {
    await this.ensure();
    const visitor = await this.visitor(h.ip, h.ua);
    const now = Date.now();
    const since = this.since(now);
    const n = this.sql.exec('SELECT COUNT(*) AS n FROM hits WHERE visitor = ? AND t >= ?', visitor, since).toArray()[0].n;
    if (n >= PER_VISITOR) return;
    this.sql.exec('INSERT INTO hits (t, lang, source, mobile, visitor, view) VALUES (?, ?, ?, ?, ?, ?)',
      now, String(h.lang), String(h.source), h.mobile ? 1 : 0, visitor, String(h.view || ''));
  }

  // what a page tells about its own opening as it is read; each message carries the whole state so far
  async seen(s) {
    const find = () => this.sql.exec('SELECT rowid AS id, n FROM hits WHERE view = ? ORDER BY t DESC LIMIT 1', s.view).toArray()[0];
    let row = find();
    if (!row) {
      // a page closed at once: the message about its opening may still be on its way
      await new Promise((done) => setTimeout(done, 500));
      row = find();
    }
    if (!row || row.n >= MAX_NOTES) return;
    this.sql.exec(`UPDATE hits SET secs = MAX(secs, ?), acts = acts | ?, lang = CASE WHEN ? <> '' THEN ? ELSE lang END,
      n = n + 1 WHERE rowid = ?`, s.secs, s.acts, s.lang, s.lang, row.id);
  }

  // the summary of the period since the last one, as the chat message and its totals; nothing if counting has not begun
  // or a summary has just gone (so a repeated run of the schedule sends nothing twice)
  report(now) {
    const s = this.get('since');
    if (!s) return null;
    const since = Number(s);
    if (now - since < 2 * 3600e3 && !this.env.STATS_ANY_HOUR) return null;
    const rows = (q) => this.sql.exec(q, since, now).toArray();
    const W = 't >= ? AND t < ?';
    const tot = rows(`SELECT COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors,
      COUNT(DISTINCT CASE WHEN mobile = 1 THEN visitor END) AS mobile FROM hits WHERE ${W}`)[0];
    const sources = rows(`SELECT source, COUNT(DISTINCT visitor) AS n FROM hits WHERE ${W} AND source <> ''
      GROUP BY source ORDER BY n DESC, source LIMIT 6`);
    const langs = rows(`SELECT lang, COUNT(DISTINCT visitor) AS n FROM hits WHERE ${W} AND lang <> ''
      GROUP BY lang ORDER BY n DESC, lang`);
    const prev = this.sql.exec('SELECT visitors, orders FROM reports ORDER BY t DESC LIMIT 1').toArray()[0];

    // how each visitor's visit went: the time over all the openings, and everything they did on any of them.
    // Only openings that name themselves are measured
    const people = new Map();
    for (const r of rows(`SELECT visitor, secs, acts FROM hits WHERE ${W} AND view <> '' ORDER BY t`)) {
      const one = people.get(r.visitor) || { secs: 0, acts: 0 };
      one.secs += r.secs;
      one.acts |= r.acts;
      people.set(r.visitor, one);
    }
    const all = [...people.values()];
    const count = (test) => all.filter(test).length;
    const times = all.map((one) => one.secs).sort((x, y) => x - y);
    const f = {
      measured: all.length,
      median: times.length ? times[Math.floor((times.length - 1) / 2)] : 0,
      under5: count((one) => one.secs < 5),
      to30: count((one) => one.secs >= 5 && one.secs < 30),
      to120: count((one) => one.secs >= 30 && one.secs < 120),
      over120: count((one) => one.secs >= 120),
      over10: count((one) => one.secs >= 10),
      menu: count((one) => one.acts & DID.menu),
      order: count((one) => one.acts & DID.order),
      route: count((one) => one.acts & DID.route),
      instagram: count((one) => one.acts & DID.instagram),
    };

    const a = when(since), b = when(now);
    const hours = (now - since) / 3600e3;
    const title = hours > 23 && hours < 25 ? 'Сайт TT Asia за сутки' : 'Сайт TT Asia';
    const period = a.day === b.day ? `${a.day}, ${a.time}–${b.time}` : `${a.day} ${a.time} — ${b.day} ${b.time}`;
    const list = (items) => items.join(' · ');
    const pct = (n, of) => (of ? Math.round((100 * n) / of) : 0);
    const lines = [`📊 <b>${title}</b> · ${period}`];
    if (tot.visitors) {
      lines.push(`Посетители: <b>${tot.visitors}</b>${prev ? ` (в прошлый раз ${prev.visitors})` : ''}`);
      lines.push(`Просмотры: ${tot.views}`);
      lines.push(`Нажали «Заказать доставку»: <b>${f.order}</b>${f.measured ? ` — ${pct(f.order, f.measured)}% посетителей` : ''}`
        + `${prev ? ` (в прошлый раз ${prev.orders})` : ''}`);
    } else {
      lines.push(`Посетителей не было${prev ? ` (в прошлый раз ${prev.visitors})` : ''}.`);
    }
    if (f.measured) {
      const m = f.measured;
      const span = (secs) => (secs < 60 ? `${secs} с` : `${Math.floor(secs / 60)} мин${secs % 60 ? ` ${secs % 60} с` : ''}`);
      const share = (n) => `${n} (${pct(n, m)}%)`;
      lines.push('');
      lines.push(`<b>Время на сайте</b>: медиана ${span(f.median)}`);
      lines.push(list([`меньше 5 с — ${f.under5}`, `5–30 с — ${f.to30}`, `30 с – 2 мин — ${f.to120}`, `дольше 2 мин — ${f.over120}`]));
      lines.push('');
      lines.push('<b>Воронка</b>');
      lines.push(`Открыли сайт — ${m}`);
      lines.push(`Остались дольше 10 с — ${share(f.over10)}`);
      lines.push(`Открыли меню — ${share(f.menu)}`);
      lines.push(`Нажали «Заказать доставку» — ${share(f.order)}`);
      lines.push(`Ещё нажали: «Как добраться» ${f.route} · Instagram ${f.instagram}`);
      if (m < tot.visitors) {
        lines.push(`Время и воронка — по ${m} из ${tot.visitors}: остальные зашли до того, как сайт начал это замерять.`);
      }
      lines.push('');
    }
    if (tot.visitors) {
      if (sources.length) lines.push(`Откуда: ${list(sources.map((r) => `${sourceName(r.source)} ${r.n}`))}`);
      if (langs.length) lines.push(`Языки: ${list(langs.map((r) => `${LANGS[r.lang] || esc(r.lang)} ${r.n}`))}`);
      lines.push(`С телефона: ${pct(tot.mobile, tot.visitors)}%`);
    }
    return {
      text: lines.join('\n'),
      totals: {
        visitors: tot.visitors, views: tot.views, orders: f.order,
        detail: JSON.stringify({ sources, langs, mobile: tot.mobile, funnel: f }),
      },
    };
  }

  // the summary has reached the chat: its period closes, the salt is thrown away and the period's rows deleted
  commit(now, totals) {
    const since = Number(this.get('since') || now);
    this.sql.exec('INSERT OR REPLACE INTO reports (t, since, visitors, views, orders, detail) VALUES (?, ?, ?, ?, ?, ?)',
      now, since, totals.visitors, totals.views, totals.orders, totals.detail);
    this.set('since', now);
    this.sql.exec("DELETE FROM meta WHERE k = 'salt'");
    this.sql.exec('DELETE FROM hits WHERE t < ?', now);
  }
}
