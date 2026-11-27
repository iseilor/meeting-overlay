const $ = (id) => document.getElementById(id);
// Обычные <script> делят глобальную область, поэтому без деструктуризации (имена из audio.js уже объявлены).
const audio = window.Audio2Text;


let settings = {};
let transcript = []; // { who: 'me' | 'them', text, pending? } — текст pending-реплики обновляется на лету
let segmenters = [];
let listening = false;
let suggesting = 0;
let translateSeq = 0;

// Перетаскивание окна за пустое место верхней панели.
const bar = document.querySelector('.bar');
let dragFrom = null;
bar.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('button, input')) return;
  dragFrom = { x: e.screenX, y: e.screenY };
  window.api.dragPhase('start');
  bar.setPointerCapture(e.pointerId);
  bar.classList.add('dragging');
});
bar.addEventListener('pointermove', (e) => {
  if (!dragFrom) return;
  const dx = Math.round(e.screenX - dragFrom.x);
  const dy = Math.round(e.screenY - dragFrom.y);
  if (!dx && !dy) return;
  window.api.moveBy(dx, dy);
  // Сдвигаем точку отсчёта ровно на отправленное смещение, чтобы дробные остатки не терялись.
  dragFrom = { x: dragFrom.x + dx, y: dragFrom.y + dy };
});
// Конец перетаскивания — по отпусканию кнопки, отмене или потере захвата: захват мыши всегда освобождается.
function endDrag(e) {
  if (dragFrom) window.api.dragPhase('end');
  dragFrom = null;
  bar.classList.remove('dragging');
  if (e && e.pointerId !== undefined && bar.hasPointerCapture(e.pointerId)) bar.releasePointerCapture(e.pointerId);
}
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) bar.addEventListener(ev, endDrag);
window.addEventListener('blur', () => endDrag());

// Сквозные клики переключает main.js (Ctrl+Shift+X); здесь только уведомление.
window.api.onLockInteractive((on) => {
  toast(on ? 'Окно кликабельно целиком (Ctrl+Shift+X — вернуть сквозные клики)' : 'Сквозные клики включены', !on);
});

// ---------- UI helpers ----------

function setText(el, text, placeholder) {
  el.textContent = text || placeholder;
  el.classList.toggle('empty', !text);
}

let toastTimer;
function toast(msg, short) {
  $('toast').textContent = msg;
  $('toast').classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.add('hidden'), short ? 2500 : 6000);
}

function syncPanelOpen() {
  // Пока открыта панель, окно кликабельно целиком.
  window.api.setPanelOpen(!!document.querySelector('.panel:not(.hidden)'));
}

function openPanel(name) {
  for (const p of ['transcript', 'context', 'settings']) {
    $(`panel-${p}`).classList.toggle('hidden', p !== name || !$(`panel-${p}`).classList.contains('hidden'));
  }
  syncPanelOpen();
}

document.querySelectorAll('[data-close]').forEach((b) => {
  b.onclick = () => {
    b.closest('.panel').classList.add('hidden');
    syncPanelOpen();
  };
});

function renderTranscript() {
  const el = $('transcript');
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  el.innerHTML = '';
  for (const t of transcript) {
    const div = document.createElement('div');
    div.className = `line ${t.who}${t.pending ? ' pending' : ''}`;
    const w = document.createElement('span');
    w.className = 'w';
    w.textContent = t.who === 'me' ? 'Я' : 'Собеседник';
    div.append(w, document.createTextNode(t.text || '…'));
    el.append(div);
  }
  if (nearBottom) el.scrollTop = el.scrollHeight;
}

// Лента разговора слева: фразы только добавляются и прокручиваются, ничего не пропадает.
function feedLine(cls, label, text) {
  const div = document.createElement('div');
  div.className = `feed-line ${cls}`;
  if (label) {
    const w = document.createElement('span');
    w.className = 'w';
    w.textContent = label;
    div.append(w);
  }
  div.append(document.createTextNode(text));
  return div;
}

function renderFeed() {
  const spoken = transcript.filter((t) => t.text);
  const feed = $('them-text');
  feed.innerHTML = '';
  for (const t of spoken) {
    const label = t.who === 'me' ? 'Я' : t.speaker ? `Собеседник ${t.speaker}` : '';
    const line = feedLine(`${t.who}${t.pending ? ' pending' : ''}`, label, t.text);
    if (t.speaker) line.dataset.speaker = ((t.speaker - 1) % 6) + 1;
    feed.append(line);
  }
  if (!spoken.length) feed.append(feedLine('placeholder', '', 'Здесь появится разговор'));
  feed.parentElement.scrollTop = 1e6;

  const tr = $('them-tr');
  tr.innerHTML = '';
  const translated = spoken.filter((t) => t.who === 'them' && t.tr);
  for (const t of translated) tr.append(feedLine('them', '', t.tr));
  if (!translated.length) tr.append(feedLine('placeholder', '', settings.translate ? 'Перевод на русский' : 'Перевод выключен'));
  tr.parentElement.scrollTop = 1e6;
}

function setLevel(id, rms) {
  const pct = Math.min(100, Math.round((rms / 0.08) * 100));
  $(id).style.setProperty('--lvl', `${pct}%`);
}

// ---------- Слушаем ----------
// После «Слушать» всё работает само: распознаём на лету, переводим, подсказываем после каждой фразы собеседника.

const inFlight = { me: false, them: false }; // не больше одного промежуточного распознавания на источник
const liveItems = { me: new Map(), them: new Map() }; // segmentId → реплика
let meetingStartedAt = null;
let lastThemSpeaker = null;

function cleanError(err) {
  // Electron оборачивает ошибки IPC: «Error invoking remote method '…': Error: …» — оставляем суть.
  return String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function spokenLines() {
  return transcript.filter((t) => t.text && !t.pending).map(({ who, speaker, text, at }) => ({ who, speaker, text, at }));
}

function beginUtterance(who, segId) {
  const item = { id: ++translateSeq, who, text: '', tr: '', at: new Date().toISOString(), pending: true, final: false, asked: false };
  liveItems[who].set(segId, item);
  transcript.push(item);
  if (who === 'them') $('them-live').classList.remove('hidden');
}

function renderLive() {
  renderTranscript();
  renderFeed();
}

// Вопрос слышен ещё до паузы: «?» в конце или вопросительные слова в начале фразы.
const QUESTION_RE =
  /\?\s*$|^(so,? |and |but |okay,? |ok,? )?(what|why|how|when|where|who|which|tell me|can you|could you|would you|do you|did you|have you|are you|is there|walk me|describe|give me)\b|^(а |и |ну )?(как|что|почему|зачем|когда|где|кто|какой|какая|какие|сколько|расскажите|расскажи|можете|сможете|успеете|есть ли)(?=[\s,.!?]|$)|сергей/i; // для кириллицы \b не работает

function looksLikeQuestion(text) {
  return QUESTION_RE.test(text.trim());
}

async function partialUtterance(who, segId, getWav) {
  const item = liveItems[who].get(segId);
  if (!item || item.final || inFlight[who]) return;
  inFlight[who] = true;
  try {
    const text = await window.api.transcribe(getWav());
    if (!item.final && text) {
      item.text = text;
      renderLive();
      // Собеседник ещё договаривает вопрос — начинаем готовить ответ заранее.
      if (who === 'them' && !item.asked && looksLikeQuestion(text) && settings.autoSuggest) {
        item.asked = true;
        suggest();
      }
    }
  } catch {
    // промежуточные ошибки не показываем — финальное распознавание сообщит
  } finally {
    inFlight[who] = false;
  }
}

async function finishUtterance(who, segId, wav) {
  const item = liveItems[who].get(segId);
  if (!item) return;
  liveItems[who].delete(segId);
  item.final = true;
  if (who === 'them') $('them-live').classList.add('hidden');

  let text = '';
  if (wav) {
    // Текст и голос определяем параллельно: Whisper на видеокарте, голос на процессоре.
    const voice = who === 'them' ? window.api.identifySpeaker(wav).catch(() => null) : null;
    try {
      text = await window.api.transcribe(wav);
    } catch (err) {
      toast(`Распознавание: ${cleanError(err)}`);
    }
    if (who === 'them') {
      // Короткие реплики («угу», «да») — голос не определить, считаем, что говорит тот же собеседник.
      item.speaker = (await voice) || lastThemSpeaker || 1;
      lastThemSpeaker = item.speaker;
    }
  }
  if (!text) {
    transcript = transcript.filter((t) => t !== item);
    renderLive();
    return;
  }
  item.text = text;
  item.pending = false;
  renderLive();
  // Стенограмма пишется в файл по ходу встречи — ничего не потеряется.
  window.api.meetingAutosave({ startedAt: meetingStartedAt, lines: spokenLines() });

  if (who === 'them') {
    if (settings.translate && settings.lang !== 'ru') translate(item);
    // Подсказку обновляем после каждой фразы собеседника; модель сама решает, нужен ли ответ.
    if (settings.autoSuggest) suggest();
  } else {
    markAnswersUsed();
    // Мои реплики с контекстом — для анализа моего стиля.
    const before = transcript.filter((t) => t.text && t !== item && !t.pending).slice(-3);
    window.api.saveMyLine({
      at: item.at,
      meeting: meetingStartedAt,
      text: item.text,
      context: before.map((t) => `${t.who === 'me' ? 'Я' : t.speaker ? `Собеседник ${t.speaker}` : 'Собеседник'}: ${t.text}`),
    });
  }
}

async function startListening() {
  const make = (who, stream) =>
    new audio.SpeechSegmenter(stream, {
      getThreshold: () => Number(settings.threshold),
      onLevel: (rms) => setLevel(who === 'me' ? 'lvl-me' : 'lvl-them', rms),
      onSpeechStart: (segId) => beginUtterance(who, segId),
      onPartial: (segId, getWav) => partialUtterance(who, segId, getWav),
      onSegment: (segId, wav) => finishUtterance(who, segId, wav),
      // Собеседника закрываем быстрее — подсказка приходит раньше.
      silenceMs: who === 'them' ? 400 : 700,
    });

  try {
    segmenters.push(make('me', await audio.getMicStream()));
  } catch (err) {
    toast(`Микрофон недоступен: ${err.message}`);
  }
  try {
    segmenters.push(make('them', await audio.getSystemAudioStream()));
  } catch (err) {
    toast(`Системный звук недоступен: ${err.message}`);
  }
  if (!segmenters.length) return;
  if (!meetingStartedAt) {
    meetingStartedAt = new Date().toISOString();
    lastThemSpeaker = null;
    window.api.resetSpeakers(); // новая встреча — голоса знакомимся заново
  }
  listening = true;
  $('listen-label').textContent = 'Стоп';
  $('btn-listen').classList.add('on');
}

function stopListening() {
  segmenters.forEach((s) => s.stop());
  segmenters = [];
  listening = false;
  $('listen-label').textContent = 'Слушать';
  $('btn-listen').classList.remove('on');
  $('them-live').classList.add('hidden');
  setLevel('lvl-me', 0);
  setLevel('lvl-them', 0);
  saveMeeting();
}

async function saveMeeting() {
  const lines = spokenLines();
  if (!lines.length) return;
  toast('Сохраняю лог встречи…', true);
  const res = await window.api.meetingSave({ startedAt: meetingStartedAt, lines });
  if (res.error) toast(`Лог сохранён без разметки собеседников: ${res.error}`);
  else toast(`Лог встречи сохранён: ${res.path}`);
}

// ---------- Перевод ----------

async function translate(item) {
  const res = await window.api.translate({ id: item.id, text: item.text });
  if (res.error) toast(`Перевод: ${res.error}`);
}

window.api.onTranslateDelta(({ id, text }) => {
  const item = transcript.find((t) => t.id === id);
  if (!item) return;
  item.tr += text;
  renderFeed();
});

// ---------- Подсказка ----------
// Подсказки идут лентой: каждая привязана к фразе собеседника, на которую отвечает, и не затирается.

let answers = []; // { anchor, raw, done, error, used, aborted }
let current = null; // подсказка, которая сейчас генерируется

function parseSuggestion(raw) {
  // Ответ модели: [SAY] … [RU] … [TIP] …  (во время стриминга маркер может прийти не целиком)
  const clean = raw.replace(/\[[A-Z]{0,3}$/, '');
  const out = { say: '', ru: '', tip: '' };
  const parts = clean.split(/\[(SAY|RU|TIP)\]/);
  if (parts.length === 1) {
    out.say = clean.trim();
    return out;
  }
  for (let i = 1; i < parts.length; i += 2) out[parts[i].toLowerCase()] = parts[i + 1].trim();
  return out;
}

function shorten(text, n = 70) {
  return text.length > n ? `${text.slice(0, n)}…` : text;
}

function answerBlock(a, field, isLast) {
  const p = parseSuggestion(a.raw);
  const div = document.createElement('div');
  div.className = `answer${isLast ? ' last' : ''}${a.used ? ' used' : ''}`;
  if (a.error) {
    div.classList.add('error');
    div.textContent = a.error;
    return div;
  }
  const silent = a.done && !p.say;
  if (field === 'say' && a.anchor) {
    const q = document.createElement('div');
    q.className = 'anchor';
    q.textContent = `↳ ${shorten(a.anchor)}`;
    div.append(q);
  }
  const body = document.createElement('div');
  if (silent) {
    // Пустой [SAY] — модель решила, что к Сергею не обращаются.
    div.classList.add('silent');
    body.textContent = field === 'say' ? `Можно не отвечать${p.tip ? ` — ${p.tip}` : ''}` : '';
  } else {
    body.textContent = field === 'say' ? p.say || '…' : p.ru;
  }
  div.append(body);
  return div;
}

function renderAnswers() {
  for (const field of ['say', 'say-ru']) {
    const el = $(field);
    el.innerHTML = '';
    const key = field === 'say' ? 'say' : 'ru';
    answers.forEach((a, i) => {
      const block = answerBlock(a, key, i === answers.length - 1);
      if (key === 'ru' && !block.textContent.trim()) return;
      el.append(block);
    });
    if (!el.children.length) {
      const ph = document.createElement('div');
      ph.className = 'feed-line placeholder';
      ph.textContent = field === 'say' ? 'Здесь появится, что ответить' : 'Ответ на русском';
      el.append(ph);
    }
    el.parentElement.scrollTop = 1e6;
  }
  const last = answers[answers.length - 1];
  const tip = last && !last.error ? parseSuggestion(last.raw).tip : '';
  const showTip = tip && parseSuggestion(last.raw).say; // для «не к вам» заметка уже в ленте
  $('tip').textContent = showTip ? `💡 ${tip}` : '';
  $('tip').classList.toggle('hidden', !showTip);
}

function markAnswersUsed() {
  // Я уже что-то сказал — последняя подсказка отработана.
  const last = answers[answers.length - 1];
  if (last && last.done) {
    last.used = true;
    renderAnswers();
  }
}

async function suggest(question) {
  const id = ++suggesting;
  const anchor = [...transcript].reverse().find((t) => t.who === 'them' && t.text)?.text || '';
  const prev = answers[answers.length - 1];
  // Незаконченную подсказку заменяем; подряд идущие «не к вам» схлопываем — лента не засоряется.
  const prevSilent = prev && prev.done && !prev.error && !parseSuggestion(prev.raw).say;
  if (prev && (!prev.done || prevSilent)) {
    current = prev;
    Object.assign(current, { anchor, raw: prev.done ? prev.raw : '', done: false, error: '', used: false, fresh: true });
  } else {
    current = { anchor, raw: '', done: false, error: '', used: false, fresh: true };
    answers.push(current);
  }
  const entry = current;
  $('sugg-status').classList.remove('hidden');
  renderAnswers();

  // Последние реплики, включая недоговорённую, — подсказка учитывает самое свежее.
  const lines = transcript.filter((t) => t.text).slice(-40).map(({ who, speaker, text }) => ({ who, speaker, text }));
  const res = await window.api.suggest({ transcript: lines, question });
  if (id !== suggesting) return; // уже запущена более свежая подсказка — она продолжит эту же запись
  $('sugg-status').classList.add('hidden');
  entry.done = true;
  if (res.error) entry.error = res.error;
  if (!entry.raw && !entry.error) entry.raw = '[SAY]'; // пустой ответ = отвечать не нужно
  renderAnswers();
}

window.api.onSuggestDelta((text) => {
  if (!current) return;
  if (current.fresh) {
    current.fresh = false;
    current.raw = '';
  }
  current.raw += text;
  renderAnswers();
});

// ---------- Контекст ----------

function renderFiles(files) {
  const ul = $('files');
  ul.innerHTML = '';
  for (const f of files) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = `${f.name} · ${Math.max(1, Math.round(f.chars / 1000))}k`;
    const btn = document.createElement('button');
    btn.className = 'icon';
    btn.textContent = '✕';
    btn.onclick = async () => renderFiles(await window.api.removeFile(f.name));
    li.append(span, btn);
    ul.append(li);
  }
}

let notesTimer;
$('notes').addEventListener('input', () => {
  clearTimeout(notesTimer);
  notesTimer = setTimeout(() => window.api.setNotes($('notes').value), 400);
});

// ---------- Настройки ----------

const SETTING_FIELDS = ['companyUrl', 'voiceThreshold', 'useProfile', 'provider', 'claudeModel', 'claudeTranslateModel', 'openaiModel', 'autoSuggest', 'translate', 'hideFromCapture', 'threshold', 'opacity'];

function fillSettings() {
  for (const key of SETTING_FIELDS) {
    const el = $(`s-${key}`);
    if (el.type === 'checkbox') el.checked = !!settings[key];
    else el.value = settings[key];
  }
}

for (const key of SETTING_FIELDS) {
  const el = $(`s-${key}`);
  el.addEventListener(el.type === 'range' ? 'input' : 'change', async () => {
    const value = el.type === 'checkbox' ? el.checked : el.type === 'range' ? Number(el.value) : el.value.trim();
    settings = await window.api.setSettings({ [key]: value });
    if (key === 'opacity') applyOpacity();
    if (key === 'translate') renderFeed();
  });
}

// ---------- Масштаб и размер ----------

async function zoomBy(step) {
  const zoom = Math.round(Math.min(1.8, Math.max(0.6, (settings.zoom || 1) + step)) * 100) / 100;
  settings = await window.api.setSettings({ zoom });
  toast(`Масштаб ${Math.round(zoom * 100)}%`, true);
}

$('btn-zoom-in').onclick = () => zoomBy(0.1);
$('btn-zoom-out').onclick = () => zoomBy(-0.1);

// Изменение размера за уголок справа внизу.
const grip = $('resize');
let resizeFrom = null;
grip.addEventListener('pointerdown', (e) => {
  resizeFrom = { x: e.screenX, y: e.screenY };
  window.api.dragPhase('start'); // окно остаётся кликабельным, пока тянем
  grip.setPointerCapture(e.pointerId);
});
grip.addEventListener('pointermove', (e) => {
  if (!resizeFrom) return;
  const dw = Math.round(e.screenX - resizeFrom.x);
  const dh = Math.round(e.screenY - resizeFrom.y);
  if (!dw && !dh) return;
  window.api.resizeBy(dw, dh);
  resizeFrom = { x: resizeFrom.x + dw, y: resizeFrom.y + dh };
});
function endResize(e) {
  if (resizeFrom) window.api.dragPhase('end');
  resizeFrom = null;
  if (e && e.pointerId !== undefined && grip.hasPointerCapture(e.pointerId)) grip.releasePointerCapture(e.pointerId);
}
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) grip.addEventListener(ev, endResize);
window.addEventListener('blur', () => endResize());

// ---------- Режим ----------

function applyOpacity() {
  document.documentElement.style.setProperty('--alpha', settings.opacity);
}

function renderMode() {
  document.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === settings.mode));
  document.querySelectorAll('[data-lang]').forEach((b) => b.classList.toggle('active', b.dataset.lang === settings.lang));
  document.body.classList.toggle('lang-ru', settings.lang === 'ru');
}

async function setLang(lang) {
  settings = await window.api.setSettings({ lang });
  renderMode();
  renderFeed();
  toast(lang === 'ru' ? 'Встреча на русском' : 'Встреча на английском: перевод на русский включён', true);
}

document.querySelectorAll('[data-lang]').forEach((b) => {
  b.onclick = () => setLang(b.dataset.lang);
});

async function setMode(mode) {
  settings = await window.api.setSettings({ mode });
  renderMode();
  toast(
    mode === 'interview'
      ? 'Режим «Собеседование»: подсказки опираются на ваш опыт из JOB searcher'
      : 'Режим «Разговор»: коллеги и уроки английского',
    true,
  );
}

document.querySelectorAll('[data-mode]').forEach((b) => {
  b.onclick = () => setMode(b.dataset.mode);
});

// ---------- Кнопки и горячие клавиши ----------

$('btn-listen').onclick = () => (listening ? stopListening() : showStart());

function showStart() {
  document.querySelectorAll('[data-start]').forEach((b) =>
    b.classList.toggle('current', b.dataset.start === `${settings.mode}:${settings.lang}`),
  );
  $('start-notes').value = $('notes').value;
  $('start').classList.remove('hidden');
  window.api.setPanelOpen(true);
  setTimeout(() => $('start-notes').focus(), 50);
}

function hideStart() {
  $('start').classList.add('hidden');
  syncPanelOpen();
}

document.querySelectorAll('[data-start]').forEach((b) => {
  b.onclick = async () => {
    const [mode, lang] = b.dataset.start.split(':');
    // «О чём встреча» — это заметки к встрече: идут в подсказки, правятся потом в 📄.
    $('notes').value = $('start-notes').value.trim();
    await window.api.setNotes($('notes').value);
    settings = await window.api.setSettings({ mode, lang });
    renderMode();
    renderFeed();
    hideStart();
    startListening();
  };
});
$('start-cancel').onclick = hideStart;

// ---------- Контекст: вкладки ----------

const TAB_HINTS = {
  profile: 'резюме, цифры, истории и ответы HR — суфлёр опирается только на это',
  rules: 'как представлять вас: что можно говорить, чего нельзя, стиль ответов',
  vacancy: 'текст вакансии и справка о компании — подсказки свяжут ваш опыт с ними',
  notes: 'на эту встречу: с кем, о чём, цели, свежие факты',
};
document.querySelectorAll('[data-tab]').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('active', x === b));
    for (const t of ['profile', 'rules', 'notes', 'vacancy']) $(t === 'vacancy' ? 'vacancy-tab' : t).classList.toggle('hidden', b.dataset.tab !== t);
    $('tab-hint').textContent = TAB_HINTS[b.dataset.tab];
  };
});

// Справка о компании: Claude изучает сайт и интернет, текст появляется по мере готовности.
$('btn-research').onclick = async () => {
  const url = $('s-companyUrl').value.trim();
  const vacancy = $('vacancy').value.trim();
  if (!url && !vacancy) {
    toast('Укажите сайт компании или вставьте текст вакансии', true);
    return;
  }
  const btn = $('btn-research');
  btn.disabled = true;
  btn.textContent = '⏳ Изучаю…';
  $('company').value = '';
  const res = await window.api.researchCompany({ url, vacancy });
  btn.disabled = false;
  btn.textContent = '🔎 Изучить компанию';
  if (res.error) toast(`Справка о компании: ${res.error}`);
  else toast('Справка о компании готова и сохранена', true);
};

window.api.onCompanyDelta((text) => {
  $('company').value += text;
  $('company').scrollTop = $('company').scrollHeight;
});

// Профиль и правила сохраняются в context/*.md сами, через полсекунды после правки.
function profileInfo(saved) {
  const k = Math.round(($('profile').value.length + $('rules').value.length) / 1000);
  $('profile-info').textContent = `${k}k симв. · ${saved ? 'сохранено' : 'папка context/'}`;
}

for (const kind of ['profile', 'rules', 'vacancy', 'company']) {
  let timer;
  $(kind).addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      window.api.saveContext(kind, $(kind).value);
      profileInfo(true);
    }, 500);
  });
}
$('btn-transcript').onclick = () => openPanel('transcript');
$('btn-context').onclick = () => openPanel('context');
$('btn-settings').onclick = () => openPanel('settings');
$('btn-hide').onclick = () => window.api.hide();
$('btn-quit').onclick = () => window.api.quit();
$('btn-add-files').onclick = async () => renderFiles(await window.api.addFiles());
$('btn-clear').onclick = () => {
  transcript = [];
  answers = [];
  lastThemSpeaker = null;
  window.api.resetSpeakers();
  current = null;
  renderAnswers();
  meetingStartedAt = null;
  renderTranscript();
  renderFeed();
};


window.api.onHotkey((name) => {
  if (name === 'suggest') suggest();
  if (name === 'toggle-listen') (listening ? stopListening() : showStart());
  if (name === 'zoom-in') zoomBy(0.1);
  if (name === 'zoom-out') zoomBy(-0.1);
  if (name === 'toggle-lang') setLang(settings.lang === 'ru' ? 'en' : 'ru');
  if (name === 'toggle-mode') setMode(settings.mode === 'interview' ? 'simple' : 'interview');
});

(async () => {
  const state = await window.api.getState();
  settings = state.settings;
  $('notes').value = state.notes;
  renderFiles(state.files);
  $('profile').value = state.profile;
  $('rules').value = state.rules;
  $('vacancy').value = state.vacancy;
  $('company').value = state.company;
  profileInfo(false);
  fillSettings();
  applyOpacity();
  renderMode();
  renderFeed();
  renderAnswers();
  // Речь распознаётся локально; ключ нужен только для перевода и подсказок.
  if (settings.provider === 'claude' && !state.keys.anthropic) {
    toast('Нет ключа Claude: впишите ANTHROPIC_API_KEY в .env и перезапустите. Речь распознаётся и без него.');
  } else if (settings.provider === 'openai' && !state.keys.openai) {
    toast('Нет ключа OpenAI: впишите OPENAI_API_KEY в .env или выберите Claude в ⚙.');
  }
})();
