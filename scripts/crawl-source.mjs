#!/usr/bin/env node
/**
 * crawl-source.mjs — walks a source site as an ordinary reader and writes an inventory.
 *
 * Read-only: it never logs in, never posts, never touches the source CMS.
 * Restartable: pages already saved under raw-html/ are reused instead of re-fetched.
 *
 * Usage:
 *   node scripts/crawl-source.mjs integralspiral
 *   node scripts/crawl-source.mjs integralspiral --refresh      # re-download everything
 *   node scripts/crawl-source.mjs integralspiral --limit 5      # first N pages, for a smoke run
 */

import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const SITES = {
  integralspiral: { origin: 'https://integralspiral.com', engine: 'tilda' },
  sdcards: { origin: 'https://sdcards.ru', engine: 'tilda' },
  'spiraldynamics-pro': { origin: 'https://spiraldynamics.pro', engine: 'wordpress' },
  weareallconnected: { origin: 'https://weareallconnected.ru', engine: 'wordpress' },
};

// Tilda answers 403 to requests without browser-like headers. This is bot protection,
// not a missing file: without these headers robots.txt and sitemap.xml look non-existent.
const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
};

const PAUSE_MS = 1200; // be a polite guest on someone else's server
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ fetching */

async function get(url, { retries = 3 } = {}) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers: HEADERS, redirect: 'follow' });
      const body = await res.text();
      if (res.status === 403 && attempt < retries) {
        await sleep(PAUSE_MS * attempt * 2);
        continue;
      }
      return { status: res.status, url: res.url, body };
    } catch (err) {
      if (attempt === retries) return { status: 0, url, body: '', error: String(err) };
      await sleep(PAUSE_MS * attempt);
    }
  }
  return { status: 0, url, body: '' };
}

/* ---------------------------------------------------------------- discovery */

async function discoverUrls(origin) {
  const found = new Map(); // url -> how we learned about it
  const add = (u, source) => {
    if (!u) return;
    let abs;
    try {
      abs = new URL(u, origin).href;
    } catch {
      return;
    }
    if (new URL(abs).origin !== origin) return;
    abs = abs.split('#')[0];
    if (!found.has(abs)) found.set(abs, source);
  };

  add(origin + '/', 'главная');

  const robots = await get(origin + '/robots.txt');
  const sitemaps = [];
  if (robots.status === 200) {
    for (const line of robots.body.split(/\r?\n/)) {
      const sm = line.match(/^\s*Sitemap:\s*(\S+)/i);
      if (sm) sitemaps.push(sm[1]);
      // Disallowed paths are still live pages: hidden from search, but reachable by link.
      const dis = line.match(/^\s*Disallow:\s*(\S+)/i);
      if (dis && !dis[1].includes('*') && dis[1] !== '/') add(dis[1], 'robots.txt (закрыт от индексации)');
    }
  }
  if (!sitemaps.length) sitemaps.push(origin + '/sitemap.xml');

  const seenSitemaps = new Set();
  while (sitemaps.length) {
    const sm = sitemaps.shift();
    if (seenSitemaps.has(sm)) continue;
    seenSitemaps.add(sm);
    await sleep(PAUSE_MS);
    const res = await get(sm);
    if (res.status !== 200) {
      console.warn(`  карта сайта ${sm}: ответ ${res.status}`);
      continue;
    }
    const isIndex = /<sitemapindex/i.test(res.body);
    for (const m of res.body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
      if (isIndex) sitemaps.push(m[1]);
      else add(m[1], path.basename(sm));
    }
  }

  return found;
}

/* ------------------------------------------------------------------ parsing */

const stripTags = (html) =>
  html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/&laquo;/g, '«')
    .replace(/&raquo;/g, '»')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/\s+/g, ' ')
    .trim();

const attr = (html, name) => {
  const m = html.match(new RegExp(`${name}=["']([^"']*)["']`, 'i'));
  return m ? m[1] : null;
};

function splitBlocks(html) {
  // Tilda renders each block as a top-level <div id="recNNNNNN" ...>.
  const marks = [...html.matchAll(/<div\s+id="rec(\d+)"[^>]*>/gi)];
  return marks.map((m, i) => ({
    id: 'rec' + m[1],
    recordType: attr(m[0], 'data-record-type'),
    html: html.slice(m.index, i + 1 < marks.length ? marks[i + 1].index : html.length),
  }));
}

function collectLinks(html, origin) {
  const internal = new Set();
  const external = new Set();
  const anchors = new Set();
  const popups = new Set();
  const mails = new Set();
  const phones = new Set();
  const broken = [];

  for (const m of html.matchAll(/href=["']([^"']*)["']/gi)) {
    // In markup an ampersand is written as &amp;. Probing the address without decoding it
    // turns a live link into a phantom 404.
    const raw = m[1].trim().replace(/&amp;/g, '&').replace(/&#38;/g, '&');
    if (!raw) continue;
    if (raw.startsWith('#popup:')) { popups.add(raw.slice(7)); continue; }
    if (raw.startsWith('#')) { anchors.add(raw); continue; }
    if (/^mailto:/i.test(raw)) {
      mails.add(raw);
      if (/^mailto:mailto:/i.test(raw)) broken.push({ href: raw, why: 'двойной mailto:' });
      continue;
    }
    if (/^tel:/i.test(raw)) { phones.add(raw); continue; }
    if (/\s/.test(raw)) broken.push({ href: raw, why: 'пробел внутри адреса' });
    let abs;
    try { abs = new URL(raw, origin); } catch { broken.push({ href: raw, why: 'неразбираемый адрес' }); continue; }
    // schema.org URLs in microdata are identifiers, not links: they stay as they are.
    if (abs.protocol === 'http:' && abs.hostname !== 'schema.org') broken.push({ href: raw, why: 'http:// вместо https://' });
    if (/\/pl\/cms\/|\/admin|wp-admin/i.test(abs.pathname)) broken.push({ href: raw, why: 'служебный адрес панели на публичной странице' });
    if (abs.origin === origin) internal.add(abs.href.split('#')[0]);
    else external.add(abs.href);
  }

  return { internal: [...internal], external: [...external], anchors: [...anchors], popups: [...popups], mails: [...mails], phones: [...phones], broken };
}

function collectImages(html) {
  const images = new Set();
  for (const m of html.matchAll(/(?:src|data-original|data-img|data-bg)=["']([^"']+\.(?:jpe?g|png|webp|gif|svg))(?:\?[^"']*)?["']/gi)) images.add(m[1]);
  for (const m of html.matchAll(/url\((?:&quot;|['"])?(https?:\/\/[^)'"]+?\.(?:jpe?g|png|webp|gif|svg))/gi)) images.add(m[1]);
  return [...images];
}

function collectForms(html) {
  const forms = [];
  for (const m of html.matchAll(/<form[\s\S]{0,400}?>/gi)) {
    const tag = m[0];
    const rest = html.slice(m.index, m.index + 20000);
    const end = rest.search(/<\/form>/i);
    const body = end === -1 ? rest : rest.slice(0, end);
    const fields = [];
    const hidden = [];
    for (const f of body.matchAll(/<(input|textarea|select)\b[^>]*>/gi)) {
      const name = attr(f[0], 'name');
      const type = attr(f[0], 'type') || f[1].toLowerCase();
      if (!name) continue;
      // Hidden fields carry the payment settings (shop id, sum, purpose) — they are part of
      // what has to be reproduced, so keep them instead of dropping them as noise.
      if (type === 'hidden') hidden.push({ name, value: (attr(f[0], 'value') || '').slice(0, 120) });
      else fields.push({ name, type, placeholder: attr(f[0], 'placeholder'), required: /required/i.test(f[0]) });
    }
    const action = attr(tag, 'action');
    forms.push({
      id: attr(tag, 'id'),
      action,
      method: attr(tag, 'method'),
      external: !!action && /^https?:/i.test(action) ? action : null,
      // An unclosed <form> with no fields is dead markup left in a custom-code block,
      // not a working form. It must not travel to the new site.
      isStub: end === -1 && fields.length === 0,
      // Tilda writes this comment when no mail/CRM service is attached to the form.
      servicesConnected: !/NO ONE SERVICES CONNECTED/i.test(body),
      hidden,
      actionType: attr(tag, 'data-formactiontype'),
      success: attr(tag, 'data-formsuccess') || attr(tag, 'data-tilda-formsuccess'),
      fields,
      buttonLabel: stripTags((body.match(/<button[\s\S]*?<\/button>/i) || [''])[0]).slice(0, 60) || null,
    });
  }
  return forms;
}

function collectCounters(html) {
  const counters = [];
  for (const m of html.matchAll(/mc\.yandex\.ru\/(?:metrika\/tag\.js\?id=|watch\/)(\d+)/g)) counters.push({ kind: 'Яндекс.Метрика', id: m[1] });
  for (const m of html.matchAll(/ym\((\d{6,})/g)) counters.push({ kind: 'Яндекс.Метрика', id: m[1] });
  for (const m of html.matchAll(/\b(G-[A-Z0-9]{6,}|UA-\d{4,}-\d+|GTM-[A-Z0-9]{5,})\b/g)) counters.push({ kind: 'Google', id: m[1] });
  for (const m of html.matchAll(/fbq\(\s*['"]init['"]\s*,\s*['"](\d+)['"]/g)) counters.push({ kind: 'Facebook Pixel', id: m[1] });
  const seen = new Set();
  return counters.filter((c) => {
    const key = c.kind + c.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function describeBlock(block) {
  const text = stripTags(block.html);
  const headings = [];
  for (const m of block.html.matchAll(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const t = stripTags(m[2]);
    if (t) headings.push({ level: Number(m[1]), text: t });
  }
  const buttons = [];
  for (const m of block.html.matchAll(/<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]{0,300}?)<\/a>/gi)) {
    const label = stripTags(m[2]);
    if (label && label.length <= 80) buttons.push({ label, href: m[1] });
  }
  return {
    id: block.id,
    recordType: block.recordType,
    isPopup: /t-popup\b/.test(block.html),
    headings,
    textLength: text.length,
    excerpt: text.slice(0, 180),
    images: collectImages(block.html).length,
    links: buttons.slice(0, 12),
    forms: collectForms(block.html).length,
  };
}

function parsePage(html, url, origin) {
  const head = html.slice(0, html.search(/<\/head>/i) + 7 || 4000);
  const blocks = splitBlocks(html).map(describeBlock);
  // Scripts contain href-looking strings in their own code; counting those as page links
  // produces phantom addresses. Links are read from the markup only.
  const links = collectLinks(html.replace(/<script[\s\S]*?<\/script>/gi, ' '), origin);
  const bodyText = stripTags(html.replace(/<div[^>]*class="[^"]*t-popup\b[\s\S]*/i, ''));

  return {
    url,
    title: stripTags((head.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [, ''])[1]),
    description: attr((head.match(/<meta[^>]+name=["']description["'][^>]*>/i) || [''])[0], 'content'),
    ogTitle: attr((head.match(/<meta[^>]+property=["']og:title["'][^>]*>/i) || [''])[0], 'content'),
    ogImage: attr((head.match(/<meta[^>]+property=["']og:image["'][^>]*>/i) || [''])[0], 'content'),
    canonical: attr((head.match(/<link[^>]+rel=["']canonical["'][^>]*>/i) || [''])[0], 'href'),
    noindex: /<meta[^>]+name=["']robots["'][^>]*noindex/i.test(head),
    tildaProjectId: attr(html, 'data-tilda-project-id'),
    tildaPageId: (html.match(/tilda-blocks-page(\d+)/) || [, null])[1],
    formsKey: attr(html, 'data-tilda-formskey'),
    headingsTotal: blocks.reduce((n, b) => n + b.headings.length, 0),
    textLength: bodyText.length,
    blocksTotal: blocks.length,
    popupBlocks: blocks.filter((b) => b.isPopup).length,
    images: collectImages(html),
    forms: collectForms(html),
    counters: collectCounters(html),
    externalHosts: [...new Set([...html.matchAll(/src=["']https?:\/\/([^/"']+)/gi)].map((m) => m[1]))],
    // Embedded third-party widgets: the school platform's payment/signup blocks, video, maps.
    embeds: [
      ...new Set([
        ...[...html.matchAll(/<script[^>]+src=["'](https?:\/\/[^"']+)["']/gi)]
          .map((m) => m[1])
          .filter((u) => !/tildacdn|mc\.yandex|connect\.facebook|googletagmanager/.test(u)),
        ...[...html.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1]),
      ]),
    ],
    links,
    blocks,
  };
}

/* ------------------------------------------------------------------ reports */

const fileNameFor = (url, origin) => {
  const p = new URL(url).href.slice(origin.length).replace(/^\/|\/$/g, '');
  return (p === '' ? 'index' : p.replace(/[^a-zA-Z0-9._-]+/g, '_')) + (p.endsWith('.html') ? '' : '.html');
};

const localStamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

function pagesMarkdown(site, pages) {
  const rows = pages.map((p) => {
    const short = new URL(p.url).pathname;
    return `| \`${short}\` | ${p.status} | ${p.title || '—'} | ${p.blocksTotal ?? '—'} | ${p.headingsTotal ?? '—'} | ${p.images?.length ?? '—'} | ${p.forms?.length ?? 0} | ${p.textLength ?? '—'} |`;
  });
  return `# Опись страниц — ${site}

> Снято скриптом \`scripts/crawl-source.mjs\` ${localStamp()}.
> Машинная версия — \`pages.json\`. Заголовки — это теги H1–H6 в разметке; у страниц Tilda
> их часто нет вовсе, текст нарисован обычными блоками.

| Адрес | Ответ | Заголовок страницы | Блоков | Заголовков | Картинок | Форм | Знаков текста |
|---|---|---|---|---|---|---|---|
${rows.join('\n')}
`;
}

function blocksMarkdown(site, pages) {
  const out = [
    `# Блоки страниц — ${site}`,
    '',
    '> Что лежит на каждой странице, сверху вниз. Это исходник техзадания на вёрстку:',
    '> дизайн собирается заново, а вот содержимое блоков должно переехать целиком.',
    '> `тип` — номер типа блока в Tilda, он же подсказка, каким компонентом это станет.',
    '',
  ];
  for (const p of pages.filter((x) => x.blocks?.length)) {
    out.push(`## ${new URL(p.url).pathname}`, '', `${p.title || 'без заголовка'} — блоков: ${p.blocksTotal}, из них попапов: ${p.popupBlocks}`, '');
    for (const b of p.blocks) {
      const head = b.headings.length ? ` · заголовок: «${b.headings[0].text.slice(0, 80)}»` : '';
      const pop = b.isPopup ? ' · **попап**' : '';
      const extras = [
        b.images ? `картинок: ${b.images}` : null,
        b.forms ? `форм: ${b.forms}` : null,
        b.textLength ? `знаков: ${b.textLength}` : null,
      ].filter(Boolean).join(', ');
      out.push(`- **${b.id}** · тип ${b.recordType || '—'}${pop}${head}`);
      if (b.excerpt) out.push(`  - текст: ${b.excerpt}${b.textLength > 180 ? '…' : ''}`);
      if (b.links.length) out.push(`  - ссылки: ${b.links.map((l) => `«${l.label}» → ${l.href}`).slice(0, 6).join('; ')}`);
      if (extras) out.push(`  - ${extras}`);
    }
    out.push('');
  }
  return out.join('\n');
}

function formsMarkdown(site, pages) {
  const out = [
    `# Формы — ${site}`,
    '',
    '> Поля переносятся один в один. Куда заявки уходят сейчас — вопрос владельцу:',
    '> у Tilda приёмник свой, после переезда его не будет (фаза 6).',
    '',
  ];
  let any = false;
  for (const p of pages.filter((x) => (x.forms || []).some((f) => !f.isStub))) {
    any = true;
    out.push(`## ${new URL(p.url).pathname}`, '');
    if (p.formsKey) out.push(`Ключ форм Tilda: \`${p.formsKey}\``, '');
    for (const f of p.forms.filter((x) => !x.isStub)) {
      out.push(`- форма \`${f.id || 'без id'}\`${f.actionType ? ` · тип отправки ${f.actionType}` : ''}${f.buttonLabel ? ` · кнопка «${f.buttonLabel}»` : ''}`);
      if (f.external) out.push(`  - **отправляется наружу:** \`${f.external}\` (${(f.method || 'get').toUpperCase()})`);
      if (f.servicesConnected === false) out.push('  - ⚠️ в разметке пометка Tilda «сервисы не подключены»: письмо с этой формы, судя по всему, никуда не уходит — заявки видны только в панели Tilda. Проверить у владельца.');
      for (const fl of f.fields) out.push(`  - поле \`${fl.name}\` (${fl.type}${fl.required ? ', обязательное' : ''})${fl.placeholder ? ` — «${fl.placeholder}»` : ''}`);
      if (f.hidden?.length) out.push(`  - скрытые поля: ${f.hidden.map((h) => `\`${h.name}\`${h.value ? ` = ${h.value}` : ''}`).join(', ')}`);
    }
    out.push('');
  }

  const embeds = new Map();
  for (const p of pages) for (const e of p.embeds || []) {
    if (!embeds.has(e)) embeds.set(e, []);
    embeds.get(e).push(new URL(p.url).pathname);
  }
  if (embeds.size) {
    out.push('## Встроенные чужие виджеты', '', 'Через них, судя по разметке, и происходит запись на курсы и оплата — форма Tilda тут ни при чём. Что каждый из них делает, подтверждается у владельца на фазе 2.', '');
    for (const [url, where] of embeds) out.push(`- \`${url}\` — страниц: ${where.length} (${where.slice(0, 4).join(', ')}${where.length > 4 ? ', …' : ''})`);
    out.push('');
  }
  const keyed = pages.filter((p) => p.formsKey && !p.forms?.length);
  if (keyed.length) {
    out.push('## Страницы с ключом форм, но без тега формы в разметке', '');
    out.push('Формы на них открываются попапами и дорисовываются скриптом Tilda уже в браузере.');
    out.push('Поля таких форм снимаются на фазе 2 из содержимого попапа.', '');
    for (const p of keyed) out.push(`- ${new URL(p.url).pathname} — ключ \`${p.formsKey}\``);
    out.push('');
  }
  if (!any && !keyed.length) out.push('_Форм не найдено._');
  return out.join('\n');
}

function unresolvedMarkdown(site, pages) {
  const out = [
    `# Нерешённое и найденные дефекты — ${site}`,
    '',
    '> Ошибки исходника чиним при переносе (решение оператора 19-08-2026), но каждое',
    '> исправление записывается сюда строкой «было — стало». Авторский текст не правим.',
    '',
  ];
  const bad = pages.filter((p) => p.status !== 200);
  out.push('## Страницы, ответившие не 200', '');
  out.push(bad.length ? bad.map((p) => `- ${p.url} → ${p.status}`).join('\n') : '_нет_', '');

  out.push('## Подозрительные ссылки', '');
  let found = false;
  for (const p of pages) {
    if (!p.links?.broken?.length) continue;
    found = true;
    out.push(`### ${new URL(p.url).pathname}`, '');
    for (const b of p.links.broken) out.push(`- \`${b.href}\` — ${b.why}`);
    out.push('');
  }
  if (!found) out.push('_нет_', '');

  const noHeadings = pages.filter((p) => p.status === 200 && p.headingsTotal === 0);
  out.push('## Страницы без единого заголовка H1–H6', '');
  out.push(
    noHeadings.length
      ? `Обычная беда zero-блоков Tilda: текст нарисован обычными блоками, поисковик структуры не видит.\nПри новой вёрстке заголовки расставляются по смыслу.\n\n${noHeadings.map((p) => `- ${new URL(p.url).pathname}`).join('\n')}`
      : '_нет_',
    ''
  );

  const deadTargets = new Map();
  const alive = new Set(pages.filter((p) => p.status === 200).map((p) => p.url.replace(/\/$/, '')));
  const checked = new Set(pages.map((p) => p.url.replace(/\/$/, '')));
  for (const p of pages) {
    for (const l of p.links?.internal || []) {
      const key = l.replace(/\/$/, '');
      if (alive.has(key) || !checked.has(key)) continue;
      if (!deadTargets.has(l)) deadTargets.set(l, new Set());
      deadTargets.get(l).add(new URL(p.url).pathname);
    }
  }
  out.push('## Внутренние ссылки в никуда', '');
  out.push(
    deadTargets.size
      ? `Эти адреса стоят ссылками на живых страницах, но сами уже не открываются. При переносе\nлибо находим, куда они должны вести, либо убираем ссылку — оставлять ведущую в пустоту нельзя.\n\n${[...deadTargets].map(([url, from]) => `- \`${new URL(url).pathname}\` — ссылаются: ${[...from].join(', ')}`).join('\n')}`
      : '_нет_',
    ''
  );

  const stubs = pages.filter((p) => (p.forms || []).some((f) => f.isStub));
  out.push('## Остатки старой разметки', '');
  out.push(
    stubs.length
      ? `Пустой незакрытый тег формы в блоке со вставленным кодом — след давно отключённого\nприёма оплаты. Ничего не отправляет и не показывает. В новый сайт не переносится.\n\n${stubs.map((p) => `- ${new URL(p.url).pathname} — ${p.forms.filter((f) => f.isStub).map((f) => f.external || 'форма без адреса').join(', ')}`).join('\n')}`
      : '_нет_',
    ''
  );

  out.push('## Вопросы, на которые нужен человек', '');
  out.push('- Куда сейчас приходят заявки с форм и кто их читает.');
  out.push('- Работает ли корзина Tilda и где принимается оплата.');
  out.push('- Нужны ли после переезда пиксель Facebook и вторая Яндекс.Метрика.');
  out.push('');
  return out.join('\n');
}

/* --------------------------------------------------------------------- main */

async function main() {
  const [siteKey, ...flags] = process.argv.slice(2);
  const site = SITES[siteKey];
  if (!site) {
    console.error(`Укажи сайт: ${Object.keys(SITES).join(' | ')}`);
    process.exit(1);
  }
  const refresh = flags.includes('--refresh');
  const limitIdx = flags.indexOf('--limit');
  const limit = limitIdx === -1 ? Infinity : Number(flags[limitIdx + 1]);

  const root = path.resolve(process.cwd());
  const outDir = path.join(root, 'inventory', siteKey);
  const rawDir = path.join(outDir, 'raw-html');
  await mkdir(rawDir, { recursive: true });

  console.log(`Разведка ${site.origin} (${site.engine})`);
  const discovered = await discoverUrls(site.origin);
  console.log(`Найдено адресов: ${discovered.size}`);

  const pages = [];
  let i = 0;
  for (const [url, source] of discovered) {
    if (++i > limit) break;
    const file = path.join(rawDir, fileNameFor(url, site.origin));
    let html = '';
    let status = 200;
    let cached = false;

    if (existsSync(file) && !refresh) {
      html = await readFile(file, 'utf8');
      cached = true;
    } else {
      await sleep(PAUSE_MS);
      const res = await get(url);
      status = res.status;
      html = res.body;
      if (status === 200 && html) await writeFile(file, html, 'utf8');
    }

    const parsed = status === 200 && html ? parsePage(html, url, site.origin) : { url };
    pages.push({ ...parsed, url, status, discoveredVia: source, rawFile: path.relative(root, file).replace(/\\/g, '/') });
    console.log(`  ${String(i).padStart(2)} ${status} ${new URL(url).pathname}${cached ? ' (из сохранённого)' : ''}`);
  }

  // Internal links can point at pages no sitemap mentions. Those addresses are live too and
  // must keep working, so we walk them in a second pass instead of only listing them.
  const known = new Set(pages.map((p) => p.url.replace(/\/$/, '')));
  const extra = new Set();
  for (const p of pages) for (const l of p.links?.internal || []) if (!known.has(l.replace(/\/$/, ''))) extra.add(l);

  if (extra.size) console.log(`\nВторой проход: ${extra.size} адресов из внутренних ссылок, которых нет в карте сайта`);
  for (const url of extra) {
    const file = path.join(rawDir, fileNameFor(url, site.origin));
    let html = '';
    let status = 200;
    if (existsSync(file) && !refresh) {
      html = await readFile(file, 'utf8');
    } else {
      await sleep(PAUSE_MS);
      const res = await get(url);
      status = res.status;
      html = res.body;
      if (status === 200 && html) await writeFile(file, html, 'utf8');
    }
    const parsed = status === 200 && html ? parsePage(html, url, site.origin) : { url };
    pages.push({ ...parsed, url, status, discoveredVia: 'внутренняя ссылка (нет в карте сайта)', rawFile: path.relative(root, file).replace(/\\/g, '/') });
    console.log(`  ${status} ${new URL(url).pathname}`);
  }

  const dead = pages.filter((p) => p.status !== 200);
  const urlsTxt = [
    '# Адреса, которые обязаны продолжать работать после переезда.',
    '# Источник: карта сайта, robots.txt и внутренние ссылки. Снято ' + localStamp() + '.',
    '',
    ...pages.filter((p) => p.status === 200).map((p) => p.url),
    ...(dead.length ? ['', '# Не отвечают уже сейчас — переносить нечего, но знать полезно:', ...dead.map((p) => `# ${p.url} → ${p.status}`)] : []),
    '',
  ].join('\n');

  await writeFile(path.join(outDir, 'pages.json'), JSON.stringify(pages, null, 2), 'utf8');
  await writeFile(path.join(outDir, 'pages.md'), pagesMarkdown(siteKey, pages), 'utf8');
  await writeFile(path.join(outDir, 'blocks.md'), blocksMarkdown(siteKey, pages), 'utf8');
  await writeFile(path.join(outDir, 'forms.md'), formsMarkdown(siteKey, pages), 'utf8');
  await writeFile(path.join(outDir, 'urls.txt'), urlsTxt, 'utf8');
  await writeFile(path.join(outDir, 'unresolved.md'), unresolvedMarkdown(siteKey, pages), 'utf8');

  const ok = pages.filter((p) => p.status === 200).length;
  const rawFiles = (await readdir(rawDir)).length;
  console.log('');
  console.log(`Готово. Страниц отвечает 200: ${ok} из ${pages.length}. Сохранено HTML-файлов: ${rawFiles}.`);
  console.log(`Картинок всего: ${new Set(pages.flatMap((p) => p.images || [])).size}`);
  console.log(`Форм найдено: ${pages.reduce((n, p) => n + (p.forms?.length || 0), 0)}`);
  console.log(`Подозрительных ссылок: ${new Set(pages.flatMap((p) => (p.links?.broken || []).map((b) => b.href))).size} уникальных`);
  console.log(`Из них пустых остатков разметки: ${pages.reduce((n, p) => n + (p.forms || []).filter((f) => f.isStub).length, 0)}`);
  if (extra.size) console.log(`Из них найдено вне карты сайта: ${extra.size}`);
  console.log(`Отчёты: inventory/${siteKey}/`);
}

main();
