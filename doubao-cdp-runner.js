const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
const DOUBAO_URL = 'https://www.doubao.com/';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function nowIso() {
  return new Date().toISOString();
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function cleanText(text) {
  return (text || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function slug(value) {
  return String(value || 'item').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'item';
}

function usage() {
  console.log(`Usage: node doubao-cdp-runner.js --task <task.json> [--cdp http://127.0.0.1:9222] [--dry-run]\n\nRuns Doubao CDP automation from a task JSON file and writes aggregate JSON results.`);
}

function parseArgs(argv) {
  const args = { cdp: DEFAULT_CDP_URL };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--task') args.task = argv[++i];
    else if (arg === '--cdp') args.cdp = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function loadTask(taskPath) {
  const resolved = path.resolve(taskPath);
  const task = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  if (!Array.isArray(task.sessions) || task.sessions.length === 0) throw new Error('Task JSON must contain non-empty sessions[].');
  for (const session of task.sessions) {
    if (!Array.isArray(session.questions) || session.questions.length === 0) throw new Error(`Session ${session.sessionName || '<unnamed>'} must contain non-empty questions[].`);
  }
  return { task, taskPath: resolved };
}

function summarizeTask(task) {
  return {
    taskName: task.taskName || 'doubao-run',
    mode: task.mode || 'separate',
    output: task.output || 'results/doubao-run-{timestamp}.json',
    totalSessions: task.sessions.length,
    totalQuestions: task.sessions.reduce((sum, session) => sum + session.questions.length, 0),
    sessions: task.sessions.map((session, index) => ({
      sessionName: session.sessionName || `session-${index + 1}`,
      newChat: session.newChat !== false,
      questionCount: session.questions.length,
    })),
  };
}

function normalizeAnswerMode(mode) {
  if (!mode) return null;
  const value = String(mode).trim().toLowerCase();
  if (value === 'fast' || value === '快速') return { value: 'fast', label: '快速' };
  if (value === 'thinking' || value === '思考') return { value: 'thinking', label: '思考' };
  throw new Error('options.answerMode must be "fast" or "thinking".');
}

function mergeOptions(task) {
  const options = {
    search: true,
    answerMode: null,
    waitStableSeconds: 5,
    intervalMs: 3000,
    timeoutMs: 180000,
    ...(task.options || {}),
  };
  options.answerMode = normalizeAnswerMode(options.answerMode);
  return options;
}

function defaultOutputPath(task) {
  return path.resolve(task.output || path.join('results', `doubao-run-${stamp()}.json`));
}

function ensureDir(fileOrDir, isFile = false) {
  fs.mkdirSync(isFile ? path.dirname(fileOrDir) : fileOrDir, { recursive: true });
}

async function getDoubaoPage(context) {
  let page = context.pages().find(p => /doubao\.com|豆包/i.test(p.url()) || /豆包|Doubao/i.test(p.title().catch ? '' : ''));
  if (!page) {
    page = await context.newPage();
    await page.goto(DOUBAO_URL, { waitUntil: 'domcontentloaded' });
  }
  await page.bringToFront();
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(1000);
  return page;
}

async function firstUsableLocator(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector);
    try {
      const count = Math.min(await locator.count(), 20);
      for (let i = count - 1; i >= 0; i -= 1) {
        const item = locator.nth(i);
        if (await item.isVisible({ timeout: 700 })) return { selector, locator: item };
      }
    } catch (_) {}
  }
  return null;
}

async function clickFirstVisible(page, locators) {
  for (const locator of locators) {
    try {
      const count = Math.min(await locator.count(), 8);
      for (let i = 0; i < count; i += 1) {
        const item = locator.nth(i);
        if (await item.isVisible({ timeout: 700 })) {
          await item.click({ timeout: 2500 });
          return true;
        }
      }
    } catch (_) {}
  }
  return false;
}

async function createNewChat(page) {
  const before = page.url();
  const clicked = await clickFirstVisible(page, [
    page.getByRole('button', { name: /新建|新对话|新会话|开启新对话|New Chat|New chat/i }),
    page.locator('a, button, [role="button"]').filter({ hasText: /新建|新对话|新会话|开启新对话|New Chat|New chat/i }),
  ]);
  if (clicked) {
    await sleep(1500);
    return { created: true, method: 'click-new-chat', from: before, to: page.url() };
  }
  await page.goto(DOUBAO_URL, { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  return { created: page.url() !== before || page.url() === DOUBAO_URL, method: 'goto-home', from: before, to: page.url() };
}

async function clickToggleIfNeeded(page, labels) {
  const result = await page.evaluate(labelSources => {
    const regexes = labelSources.map(source => new RegExp(source, 'i'));
    const clean = text => (text || '').replace(/\s+/g, ' ').trim();
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const candidates = Array.from(document.querySelectorAll('button, [role="button"], [aria-pressed], [class*=toggle], [class*=button]'))
      .filter(visible)
      .map(el => {
        const rect = el.getBoundingClientRect();
        return {
          el,
          text: clean(el.innerText || el.textContent || ''),
          ariaPressed: el.getAttribute('aria-pressed'),
          ariaChecked: el.getAttribute('aria-checked'),
          className: String(el.className || ''),
          x: rect.x,
          y: rect.y,
        };
      })
      .filter(item => regexes.some(regex => regex.test(item.text)))
      .sort((a, b) => b.y - a.y);
    const item = candidates[0];
    if (!item) return { found: false, enabled: false, clicked: false };
    const serialized = `${item.ariaPressed || ''} ${item.ariaChecked || ''} ${item.className}`.toLowerCase();
    const selected = /true|selected|active|checked/.test(serialized);
    if (!selected) item.el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    return {
      found: true,
      enabled: true,
      clicked: !selected,
      state: {
        text: item.text,
        ariaPressed: item.ariaPressed,
        ariaChecked: item.ariaChecked,
        className: item.className,
        x: Math.round(item.x),
        y: Math.round(item.y),
      },
    };
  }, labels.map(label => label.source || String(label).replace(/^\/(.*)\/[a-z]*$/i, '$1'))).catch(error => ({ found: false, enabled: false, clicked: false, error: error.message }));
  if (result.clicked) await sleep(500);
  return result;
}

async function getActiveAnswerMode(page) {
  return page.evaluate(() => {
    const clean = text => (text || '').replace(/\s+/g, ' ').trim();
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const candidates = Array.from(document.querySelectorAll('button, [role="button"], [data-dbx-name="button"]'))
      .filter(visible)
      .map(el => ({ text: clean(el.innerText || el.textContent || ''), y: el.getBoundingClientRect().y }))
      .filter(item => /^(快速|思考)$/.test(item.text))
      .sort((a, b) => b.y - a.y);
    return candidates[0] ? candidates[0].text : '';
  }).catch(() => '');
}

async function ensureAnswerMode(page, mode) {
  if (!mode) return { skipped: true };
  const before = await getActiveAnswerMode(page);
  if (before === mode.label) return { requested: mode.value, label: mode.label, before, after: before, clicked: false, selected: true };

  const opener = await firstUsableLocator(page, [
    'button:has-text("快速")',
    'button:has-text("思考")',
    '[role="button"]:has-text("快速")',
    '[role="button"]:has-text("思考")',
  ]);
  if (!opener) return { requested: mode.value, label: mode.label, before, after: before, clicked: false, selected: false, error: 'No visible answer mode opener found.' };

  await opener.locator.click({ timeout: 3000 });
  await sleep(500);
  await page.getByText(mode.label, { exact: true }).last().click({ timeout: 3000 });
  await sleep(700);
  const after = await getActiveAnswerMode(page);
  return { requested: mode.value, label: mode.label, before, after, clicked: true, selected: after === mode.label, openerSelector: opener.selector };
}

async function ensureQuestionOptions(page, options) {
  const debug = {};
  if (options.answerMode) debug.answerMode = await ensureAnswerMode(page, options.answerMode);
  if (options.search) debug.search = await clickToggleIfNeeded(page, [/联网|搜索|资料|引用|Search|Web/i]);
  return debug;
}

async function sendQuestion(page, question) {
  const input = await firstUsableLocator(page, [
    '#input-engine-container textarea[placeholder*="发消息"]',
    '#input-engine-container textarea',
    'textarea:not([aria-hidden="true"]):not([tab-index="-1"])',
    '[contenteditable="true"]',
    '[role="textbox"]',
    'div[contenteditable="true"]',
    'textarea',
  ]);
  if (!input) throw new Error('No visible Doubao input textbox found near #input-engine-container or generic textbox selectors.');
  await input.locator.click();
  const tagName = await input.locator.evaluate(el => el.tagName.toLowerCase());
  if (tagName === 'textarea' || tagName === 'input') await input.locator.fill(question);
  else {
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.type(question);
  }
  await page.keyboard.press('Enter');
  return input.selector;
}

async function waitForAnswerComplete(page, question, options) {
  let last = '';
  let stable = 0;
  const requiredStable = Math.max(1, Number(options.waitStableSeconds || 5));
  const samples = [];
  const start = Date.now();
  while (Date.now() - start < Number(options.timeoutMs || 180000)) {
    const state = await page.evaluate(q => {
      const clean = text => (text || '').replace(/\s+/g, ' ').trim();
      const body = clean(document.body.innerText || '');
      const idx = body.lastIndexOf(q);
      const tail = idx >= 0 ? body.slice(idx) : body.slice(-6000);
      return { body, tail };
    }, question).catch(() => ({ body: '', tail: '' }));
    const hasStop = /停止生成|停止回答|Stop generating|Generating/i.test(state.body);
    const hasAnyAnswer = state.tail.replace(question, '').trim().length > 20;
    if (state.tail === last && hasAnyAnswer) stable += 1;
    else {
      stable = 0;
      last = state.tail;
    }
    samples.push({ elapsedMs: Date.now() - start, tailLength: state.tail.length, stable, hasStop, hasAnyAnswer });
    if (stable >= requiredStable && !hasStop) break;
    await sleep(1000);
  }
  return samples.slice(-20);
}

async function expandSourcePanels(page) {
  const clickResult = await page.evaluate(() => {
    const clean = text => (text || '').replace(/\s+/g, ' ').trim();
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const candidates = Array.from(document.querySelectorAll('[data-plugin-identifier*="search_query_result_block"], [class*=cursor-pointer], button, [role="button"], div, span'))
      .filter(visible)
      .map(el => ({ el, text: clean(el.innerText || el.textContent || '') }))
      .filter(item => /参考\s*\d+\s*篇资料/.test(item.text));
    const target = candidates[candidates.length - 1];
    if (!target) return { clicked: false, labels: [], expanded: false, anchorCount: 0 };
    target.el.scrollIntoView({ block: 'center' });
    target.el.click();
    return { clicked: true, labels: [target.text], expanded: false, anchorCount: 0 };
  }).catch(error => ({ clicked: false, labels: [], expanded: false, anchorCount: 0, error: error.message }));

  if (!clickResult.clicked) return clickResult;

  const expanded = await page.waitForFunction(() => {
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    return Array.from(document.querySelectorAll('a[href]'))
      .filter(visible)
      .filter(a => {
        const href = a.href;
        return href && !href.includes('doubao.com/chat') && !href.includes('doubao.com/conversation') && !href.includes('byteimg.com') && !href.includes('bytedance') && !href.startsWith('javascript:');
      }).length;
  }, null, { timeout: 5000 }).then(handle => handle.jsonValue()).catch(() => 0);

  return { ...clickResult, expanded: expanded > 0, anchorCount: expanded };
}async function saveDebugArtifacts(page, baseDir, name) {
  const snapshotDir = path.join(baseDir, 'snapshots');
  ensureDir(snapshotDir);
  const htmlSnapshot = path.join(snapshotDir, `${name}.html`);
  const screenshot = path.join(snapshotDir, `${name}.png`);
  fs.writeFileSync(htmlSnapshot, await page.content(), 'utf8');
  await page.screenshot({ path: screenshot, fullPage: true }).catch(() => {});
  return { htmlSnapshot, screenshot };
}

async function extractLatestTurn(page, question) {
  return page.evaluate(q => {
    const clean = text => (text || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    const isExternal = href => href && !href.includes('doubao.com/chat') && !href.includes('doubao.com/conversation') && !href.includes('byteimg.com') && !href.includes('bytedance') && !href.startsWith('javascript:');
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const stripUiTail = text => clean(text.replace(/下载豆包电脑版[\s\S]*$/, '').replace(/快速\n新[\s\S]*$/, ''));
    const textFrom = el => {
      const clone = el.cloneNode(true);
      clone.querySelectorAll([
        '[data-foundation-type*=action-bar]',
        '[data-foundation-type*=suggest]',
        '.suggest-message-list-wrapper-QLdGFg',
        '.suggest-list-item',
        '.container-nwZZTr',
        '#input-engine-container',
      ].join(',')).forEach(node => node.remove());
      return stripUiTail(clone.innerText || clone.textContent || '');
    };
    const body = clean(document.body.innerText || '');
    const questionIndex = body.lastIndexOf(q);
    const latestText = questionIndex >= 0 ? body.slice(questionIndex) : body.slice(-8000);
    const receiveMessages = Array.from(document.querySelectorAll('[data-copy-telemetry="right_click_copy"]'))
      .filter(visible)
      .map(textFrom)
      .filter(text => text && text !== q && !text.includes('发消息'));
    const answer = receiveMessages.length ? receiveMessages[receiveMessages.length - 1] : stripUiTail(latestText.replace(q, ''));
    const textSources = Array.from(new Set(answer.split(/\n+/)
      .filter(line => /^来源[:：]/.test(line.trim()))
      .flatMap(line => line.replace(/^来源[:：]\s*/, '').split(/[；;]/))
      .map(item => clean(item.replace(/[。.]$/, '')))
      .filter(Boolean)))
      .map(title => ({ title, url: '', snippet: title, type: 'text_source' }));
    const anchors = Array.from(document.querySelectorAll('a[href]'))
      .filter(visible)
      .map(a => {
        let parent = a;
        for (let i = 0; i < 3 && parent.parentElement; i += 1) parent = parent.parentElement;
        return {
          title: clean(a.innerText || a.textContent || a.getAttribute('title') || a.href),
          url: a.href,
          snippet: clean(parent.innerText || '').slice(0, 1200),
          type: /引用|来源|网页|搜索/.test(clean(parent.innerText || '')) ? 'source_candidate' : 'link',
        };
      })
      .filter(source => isExternal(source.url));
    const byUrl = new Map();
    for (const source of anchors) if (!byUrl.has(source.url)) byUrl.set(source.url, source);
    for (const source of textSources) if (!byUrl.has(source.title)) byUrl.set(source.title, source);
    return {
      question: q,
      thinking: '',
      answer,
      sources: Array.from(byUrl.values()),
      debug: { questionFound: questionIndex >= 0, latestTextPreview: latestText.slice(0, 1200), receiveMessageCount: receiveMessages.length },
    };
  }, question);
}
async function runQuestion(page, question, options, outputBaseDir, sessionName, index) {
  const askedAt = nowIso();
  const debug = { notes: [] };
  try {
    Object.assign(debug, await ensureQuestionOptions(page, options));
    debug.inputSelector = await sendQuestion(page, question);
    debug.waitSamples = await waitForAnswerComplete(page, question, options);
    debug.sourcePanelExpanded = await expandSourcePanels(page);
    const extracted = await extractLatestTurn(page, question);
    const artifacts = await saveDebugArtifacts(page, outputBaseDir, `${slug(sessionName)}-${index}-${stamp()}`);
    return {
      index,
      question,
      askedAt,
      finishedAt: nowIso(),
      thinking: extracted.thinking,
      answer: extracted.answer,
      sources: extracted.sources,
      status: extracted.answer ? (extracted.sources.length ? 'success' : 'partial') : 'partial',
      error: null,
      debug: {
        searchEnabled: Boolean(debug.search && debug.search.enabled),
        newChatCreated: debug.newChatCreated,
        answerMode: debug.answerMode,
        sourcePanelExpanded: debug.sourcePanelExpanded,
        sourceCount: extracted.sources.length,
        screenshot: artifacts.screenshot,
        htmlSnapshot: artifacts.htmlSnapshot,
        inputSelector: debug.inputSelector,
        extraction: extracted.debug,
      },
    };
  } catch (error) {
    const artifacts = await saveDebugArtifacts(page, outputBaseDir, `${slug(sessionName)}-${index}-error-${stamp()}`).catch(() => ({}));
    return {
      index,
      question,
      askedAt,
      finishedAt: nowIso(),
      thinking: '',
      answer: '',
      sources: [],
      status: /login|captcha|验证|登录|No visible/i.test(error.message) ? 'blocked' : 'failed',
      error: error.message,
      debug: {
        searchEnabled: Boolean(debug.search && debug.search.enabled),
        newChatCreated: debug.newChatCreated,
        answerMode: debug.answerMode,
        sourceCount: 0,
        screenshot: artifacts.screenshot,
        htmlSnapshot: artifacts.htmlSnapshot,
        notes: debug.notes,
      },
    };
  }
}

async function runTask(task, cdpUrl) {
  const options = mergeOptions(task);
  const output = defaultOutputPath(task);
  const outputBaseDir = path.dirname(output);
  ensureDir(output, true);
  ensureDir(path.join(outputBaseDir, 'snapshots'));

  const aggregate = {
    taskName: task.taskName || 'doubao-run',
    mode: task.mode || 'separate',
    startedAt: nowIso(),
    finishedAt: null,
    totalSessions: task.sessions.length,
    totalQuestions: task.sessions.reduce((sum, session) => sum + session.questions.length, 0),
    sessions: [],
  };

  const browser = await chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] || await browser.newContext();
  const page = await getDoubaoPage(context);

  for (let s = 0; s < task.sessions.length; s += 1) {
    const session = task.sessions[s];
    const sessionName = session.sessionName || `session-${s + 1}`;
    const sessionOut = { sessionName, conversationUrl: page.url(), results: [] };
    if (session.newChat !== false) sessionOut.newChat = await createNewChat(page).catch(error => ({ created: false, error: error.message }));
    for (let q = 0; q < session.questions.length; q += 1) {
      const result = await runQuestion(page, session.questions[q], options, outputBaseDir, sessionName, q + 1);
      result.debug.newChatCreated = Boolean(sessionOut.newChat && sessionOut.newChat.created);
      sessionOut.results.push(result);
      sessionOut.conversationUrl = page.url();
      fs.writeFileSync(output, JSON.stringify({ ...aggregate, sessions: [...aggregate.sessions, sessionOut], finishedAt: nowIso() }, null, 2), 'utf8');
      if (options.intervalMs) await sleep(Number(options.intervalMs));
    }
    aggregate.sessions.push(sessionOut);
  }
  aggregate.finishedAt = nowIso();
  fs.writeFileSync(output, JSON.stringify(aggregate, null, 2), 'utf8');
  return output;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.task) {
    usage();
    process.exit(args.help ? 0 : 1);
  }
  const { task, taskPath } = loadTask(args.task);
  if (args.dryRun) {
    console.log(JSON.stringify({ taskPath, cdp: args.cdp, dryRun: true, summary: summarizeTask(task) }, null, 2));
    process.exit(0);
  }
  console.log(`[doubao-cdp] task=${taskPath}`);
  console.log(`[doubao-cdp] cdp=${args.cdp}`);
  const output = await runTask(task, args.cdp);
  console.log(`[doubao-cdp] output=${output}`);
  process.exit(0);
}

main().catch(error => {
  console.error(`[doubao-cdp] failed: ${error.stack || error.message}`);
  process.exit(1);
});
