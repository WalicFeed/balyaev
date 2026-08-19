#!/usr/bin/env node
/**
 * check-external-links.mjs — probes every external link found by crawl-source.mjs and says
 * which of them still work. A ten-year-old site links to domains that no longer exist;
 * carrying those over means shipping dead ends to visitors.
 *
 * Reads:  inventory/<site>/pages.json
 * Writes: inventory/<site>/external-links.md
 *
 * Usage: node scripts/check-external-links.mjs integralspiral
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
};

// Reachability from Russia is not the same thing as being alive: these services are blocked
// here, so a failure tells us nothing about the link itself.
const BLOCKED_IN_RU = /(^|\.)(facebook\.com|instagram\.com|twitter\.com|x\.com|fb\.me)$/i;
// Infrastructure of the source platform — not editorial links, no point in probing them.
const PLATFORM = /(^|\.)(tildacdn\.com|tilda\.cc|tilda\.ws|fonts\.gstatic\.com|fonts\.googleapis\.com|schema\.org)$/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probe(url, { retries = 2 } = {}) {
  for (let i = 1; i <= retries; i++) {
    try {
      const res = await fetch(url, { headers: HEADERS, redirect: 'follow', signal: AbortSignal.timeout(15000) });
      return { status: res.status, finalUrl: res.url };
    } catch (err) {
      const code = String(err.cause?.code || err.name || err.message).slice(0, 60);
      if (i === retries) return { status: 0, error: code };
      await sleep(1500);
    }
  }
}

/** Turns a raw probe result into a verdict a human can act on. */
function classify(url, res) {
  const cert = /SELF_SIGNED|CERT|TLS|SSL/i.test(res.error || '');
  const gone = /ENOTFOUND|EAI_AGAIN/i.test(res.error || '');
  const timeout = /TIMEOUT|ABORT/i.test(res.error || '');
  if (gone) return { verdict: 'dead', why: 'домена не существует' };
  if (cert) return { verdict: 'cert', why: 'сертификат не в порядке — посетитель видит предупреждение браузера' };
  if (timeout) return { verdict: 'timeout', why: 'сервер не ответил за 15 секунд' };
  if (res.status === 0) return { verdict: 'dead', why: res.error || 'не открылся' };
  if (res.status === 404 || res.status === 410) return { verdict: 'gone', why: 'страница удалена' };
  if (res.status === 401 || res.status === 403) return { verdict: 'guarded', why: 'сайт отвечает, но закрывается от автоматических запросов — вероятно, для человека ссылка рабочая' };
  if (res.status >= 500) return { verdict: 'server-error', why: `сервер отвечает ошибкой ${res.status}` };
  return { verdict: 'ok', why: '' };
}

async function main() {
  const siteKey = process.argv[2];
  if (!siteKey) {
    console.error('Укажи сайт, например: node scripts/check-external-links.mjs integralspiral');
    process.exit(1);
  }
  const dir = path.join(process.cwd(), 'inventory', siteKey);
  const pages = JSON.parse(await readFile(path.join(dir, 'pages.json'), 'utf8'));

  const where = new Map();
  const nonWeb = new Map(); // javascript:, tg:, viber: and friends — not addresses to probe
  for (const p of pages) {
    for (const l of p.links?.external || []) {
      const from = new URL(p.url).pathname;
      let parsed;
      try { parsed = new URL(l); } catch { continue; }
      if (!/^https?:$/.test(parsed.protocol)) {
        if (!nonWeb.has(l)) nonWeb.set(l, new Set());
        nonWeb.get(l).add(from);
        continue;
      }
      if (PLATFORM.test(parsed.hostname)) continue;
      if (!where.has(l)) where.set(l, new Set());
      where.get(l).add(from);
    }
  }

  console.log(`Проверяю ${where.size} внешних ссылок…`);
  const results = [];
  let n = 0;
  for (const [url, pagesSet] of where) {
    const host = new URL(url).hostname;
    const on = [...pagesSet];
    if (BLOCKED_IN_RU.test(host)) {
      results.push({ url, host, verdict: 'skipped', why: 'сервис заблокирован в РФ — проверка ничего не покажет', pages: on });
      continue;
    }
    await sleep(600);
    const res = await probe(url);
    const { verdict, why } = classify(url, res);
    let httpsWorks = null;
    if (url.startsWith('http://')) {
      await sleep(600);
      const alt = await probe(url.replace('http://', 'https://'), { retries: 1 });
      httpsWorks = alt.status >= 200 && alt.status < 400;
    }
    results.push({ url, host, status: res.status, error: res.error, finalUrl: res.finalUrl, verdict, why, httpsWorks, pages: on });
    if (++n % 10 === 0) console.log(`  проверено ${n}`);
  }

  const by = (v) => results.filter((r) => r.verdict === v);
  const line = (r) =>
    `- \`${r.url}\`${r.status ? ` → ${r.status}` : ''}${r.why ? ` — ${r.why}` : ''}\n  - на страницах: ${r.pages.join(', ')}`;
  const upgradable = results.filter((r) => r.httpsWorks === true);
  const stayHttp = results.filter((r) => r.url.startsWith('http://') && r.httpsWorks === false);

  const section = (title, rows, intro) =>
    `## ${title}\n\n${rows.length ? (intro ? intro + '\n\n' : '') + rows.map(line).join('\n') : '_нет_'}\n`;

  const md = `# Внешние ссылки — ${siteKey}

> Проверено скриптом \`scripts/check-external-links.mjs\`. Здесь только ссылки наружу:
> служебные адреса самой Tilda, шрифты и микроразметку не проверяем. Ссылки на сервисы,
> заблокированные в России, тоже не проверяем — неудача запроса сказала бы про блокировку,
> а не про ссылку.

Проверено ${results.length} ссылок. Работают: ${by('ok').length}. Требуют решения:
${by('dead').length + by('gone').length + by('cert').length + by('timeout').length + by('server-error').length}.

${section('Мёртвые: домена больше нет', by('dead'), 'Ссылку нельзя переносить как есть — она ведёт в пустоту.\nПо каждой: найти новый адрес или снять ссылку, оставив текст.')}
${section('Страница удалена (404)', by('gone'), 'Домен жив, а страница — нет. Среди них могут быть кнопки покупки и записи:\nтакую ссылку надо не просто убрать, а заменить рабочей. Спросить владельца.')}
${section('Сертификат не в порядке', by('cert'), 'Сайт открывается, но браузер показывает предупреждение. Ссылку оставляем,\nвладельцу стоит сообщить — это чужие сайты, чинить их не наша работа.')}
${section('Не ответили вовремя', by('timeout'), 'Может быть временная недоступность. Перед переносом проверить ещё раз.')}
${section('Сервер отвечает ошибкой', by('server-error'))}
${section('Отвечают, но закрыты от роботов', by('guarded'), 'Скорее всего рабочие: сайт просто не любит автоматические запросы.\nПри переносе открыть глазами выборочно.')}
## Можно перевести на https

${upgradable.length ? 'Сейчас ссылка идёт по http://, а сайт открывается и по https:// — при переносе меняем.\n\n' + upgradable.map((r) => `- \`${r.url}\` → \`${r.url.replace('http://', 'https://')}\``).join('\n') : '_нет_'}

## Остаются по http

${stayHttp.length ? 'По https сайт не открывается — ссылка остаётся как есть, иначе сломается.\n\n' + stayHttp.map((r) => `- \`${r.url}\``).join('\n') : '_нет_'}

## Не веб-ссылки

${nonWeb.size ? 'Это не адреса страниц, проверять их запросом бессмысленно. `javascript:` — след кнопки\n«наверх» от Tilda, в новой вёрстке она делается своим кодом. `tg://` — рабочие ссылки\nна телеграм-ботов, их надо перенести и проверить руками.\n\n' + [...nonWeb].map(([u, from]) => `- \`${u}\`\n  - на страницах: ${[...from].join(', ')}`).join('\n') : '_нет_'}

${section('Не проверялись', by('skipped'))}
${section('Работают', by('ok'))}`;

  await writeFile(path.join(dir, 'external-links.md'), md, 'utf8');
  console.log('');
  console.log(`Работают: ${by('ok').length}, мёртвых доменов: ${by('dead').length}, удалённых страниц: ${by('gone').length},`);
  console.log(`с плохим сертификатом: ${by('cert').length}, без ответа: ${by('timeout').length}, ошибка сервера: ${by('server-error').length},`);
  console.log(`закрыты от роботов: ${by('guarded').length}, пропущено: ${by('skipped').length}, не веб-ссылок: ${nonWeb.size}`);
  console.log(`Можно перевести на https: ${upgradable.length}`);
  console.log(`Отчёт: inventory/${siteKey}/external-links.md`);
}

main();
