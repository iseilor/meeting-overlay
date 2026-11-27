const path = require('path');
const fs = require('fs');
const {
  app,
  BrowserWindow,
  ipcMain,
  globalShortcut,
  dialog,
  session,
  desktopCapturer,
  screen,
} = require('electron');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const llm = require('./llm');
const profile = require('./profile');
const stt = require('./stt');
const speakers = require('./speakers');

const DEFAULT_SETTINGS = {
  mode: 'simple', // 'simple' — коллеги / урок английского, 'interview' — собеседование
  userName: process.env.USER_NAME || 'Пользователь', // суфлёр понимает, когда обращаются именно к вам
  lang: 'en', // язык встречи, выбирается заранее: 'ru' | 'en'
  provider: 'claude', // 'claude' | 'openai'
  claudeModel: process.env.CLAUDE_MODEL || 'claude-sonnet-5-5', // подсказки
  claudeTranslateModel: process.env.CLAUDE_TRANSLATE_MODEL || 'claude-haiku-5-5', // перевод: быстро и дёшево
  openaiModel: process.env.OPENAI_MODEL || 'gpt-5.5',
  autoSuggest: true,
  useProfile: true, // локальный профиль пользователя из context/ в подсказках
  companyUrl: '', // сайт компании для справки перед собеседованием
  voiceThreshold: 0.72, // сходство голоса, начиная с которого это тот же собеседник
  zoom: 1,
  translate: true,
  threshold: 0.012,
  opacity: 0.95,
  hideFromCapture: true,
};

// Журнал для отладки: ошибки main-процесса и консоль окна.
const logPath = () => path.join(app.getPath('userData'), 'overlay.log');
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' ')}
`;
  try {
    fs.appendFileSync(logPath(), line);
  } catch {}
}
process.on('uncaughtException', (err) => log('uncaughtException', err));
process.on('unhandledRejection', (err) => log('unhandledRejection', err));

const storePath = () => path.join(app.getPath('userData'), 'store.json');

function loadStore() {
  try {
    const data = JSON.parse(fs.readFileSync(storePath(), 'utf8'));
    return {
      settings: { ...DEFAULT_SETTINGS, ...data.settings },
      notes: data.notes || '',
      files: data.files || [],
      bounds: data.bounds || null,
    };
  } catch {
    return { settings: { ...DEFAULT_SETTINGS }, notes: '', files: [], bounds: null };
  }
}

function saveStore() {
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify(store, null, 2), 'utf8');
}

let store;
let win;
// По умолчанию окно пропускает клики насквозь; рендерер включает их над кнопками.
// Ctrl+Shift+X делает окно кликабельным целиком (прокрутка, выделение текста).
let lockedInteractive = false;
let currentSuggestion = null;

function fullContext() {
  const parts = [];
  // Профиль и правила нужны только на собеседовании; в обычных разговорах — лишний контекст.
  if (store.settings.useProfile && store.settings.mode === 'interview') parts.push(profile.candidateContext());
  if (store.notes.trim()) parts.push(`## Заметки пользователя\n${store.notes.trim()}`);
  for (const f of store.files) parts.push(`## Файл: ${f.name}\n${f.text}`);
  return parts.join('\n\n');
}

function defaultBounds() {
  // Широкая полоса внизу по центру — не закрывает лица в видеозвонке.
  const { workArea } = screen.getPrimaryDisplay();
  const width = Math.min(1040, workArea.width - 40);
  const height = 330;
  return {
    width,
    height,
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: workArea.y + workArea.height - height - 16,
  };
}

function createWindow() {
  win = new BrowserWindow({
    ...(store.bounds || defaultBounds()),
    minWidth: 640,
    minHeight: 220,
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true);
  // Окно не попадает в демонстрацию экрана и запись (Windows 10 2004+ / macOS).
  win.setContentProtection(store.settings.hideFromCapture);
  win.setIgnoreMouseEvents(true);
  win.webContents.on('console-message', (e) => log('renderer:', e.level, e.message));
  win.webContents.on('did-finish-load', () => win.webContents.setZoomFactor(store.settings.zoom));
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  let boundsTimer;
  const rememberBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      store.bounds = win.getBounds();
      saveStore();
    }, 500);
  };
  win.on('moved', rememberBounds);
  win.on('resized', rememberBounds);
}

function setupSystemAudioCapture() {
  // getDisplayMedia в рендерере → отдаём экран + системный звук (loopback) без диалога выбора.
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    const sources = await desktopCapturer.getSources({ types: ['screen'] });
    callback({ video: sources[0], audio: 'loopback' });
  });
}

function registerShortcuts() {
  globalShortcut.register('CommandOrControl+Shift+O', () => {
    if (win.isVisible()) win.hide();
    else win.showInactive();
  });
  globalShortcut.register('CommandOrControl+Shift+Space', () => {
    win.webContents.send('hotkey', 'suggest');
  });
  globalShortcut.register('CommandOrControl+Shift+R', () => {
    win.webContents.send('hotkey', 'toggle-listen');
  });
  globalShortcut.register('CommandOrControl+Shift+=', () => win.webContents.send('hotkey', 'zoom-in'));
  globalShortcut.register('CommandOrControl+Shift+-', () => win.webContents.send('hotkey', 'zoom-out'));
  globalShortcut.register('CommandOrControl+Shift+L', () => win.webContents.send('hotkey', 'toggle-lang'));
  globalShortcut.register('CommandOrControl+Shift+M', () => {
    win.webContents.send('hotkey', 'toggle-mode');
  });
  globalShortcut.register('CommandOrControl+Shift+X', () => {
    lockedInteractive = !lockedInteractive;
    updateMouseMode();
    win.webContents.send('lock-interactive', lockedInteractive);
  });
}

const fileList = () => store.files.map((f) => ({ name: f.name, chars: f.text.length }));

ipcMain.handle('state:get', () => ({
  settings: store.settings,
  notes: store.notes,
  files: fileList(),
  profile: profile.read('profile'),
  rules: profile.read('rules'),
  vacancy: profile.read('vacancy'),
  company: profile.read('company'),
  keys: { openai: llm.hasKey('OPENAI_API_KEY'), anthropic: llm.hasKey('ANTHROPIC_API_KEY') || llm.hasKey('ANTHROPIC_AUTH_TOKEN') },
}));

ipcMain.handle('settings:set', (_e, patch) => {
  store.settings = { ...store.settings, ...patch };
  saveStore();
  win.setContentProtection(store.settings.hideFromCapture);
  win.webContents.setZoomFactor(store.settings.zoom);
  return store.settings;
});

ipcMain.handle('context:save', (_e, kind, text) => profile.save(kind, text));

// Справка о компании: Claude открывает сайт и ищет в интернете, текст идёт в оверлей по мере готовности.
ipcMain.handle('company:research', async (event, { url, vacancy }) => {
  let text = '';
  try {
    await llm.companyBrief(store.settings, {
      url,
      vacancy,
      onText: (delta) => {
        text += delta;
        if (!event.sender.isDestroyed()) event.sender.send('company:delta', delta);
      },
    });
    profile.save('company', text.trim());
    return { ok: true };
  } catch (err) {
    log('company', err);
    return { ok: false, error: err.message || String(err) };
  }
});

ipcMain.handle('notes:set', (_e, notes) => {
  store.notes = notes;
  saveStore();
});

ipcMain.handle('files:add', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Загрузить контекст',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Текст', extensions: ['txt', 'md', 'csv', 'json', 'html', 'xml', 'yaml', 'yml', 'log'] }],
  });
  for (const p of res.filePaths) {
    const name = path.basename(p);
    const text = fs.readFileSync(p, 'utf8');
    store.files = store.files.filter((f) => f.name !== name).concat({ name, text });
  }
  saveStore();
  return fileList();
});

ipcMain.handle('files:remove', (_e, name) => {
  store.files = store.files.filter((f) => f.name !== name);
  saveStore();
  return fileList();
});

// ---------- Распознавание речи (локальный Whisper) ----------

ipcMain.handle('stt:transcribe', async (_e, wav) => {
  // Подсказка для распознавания: тема разговора + начало заметок (имена, термины).
  const { mode, lang } = store.settings;
  const topic =
    lang === 'ru'
      ? mode === 'interview' ? 'Собеседование на работу.' : 'Рабочий разговор с коллегами.'
      : mode === 'interview' ? 'Job interview.' : 'English conversation lesson.';
  try {
    return await stt.transcribe(wav, { language: lang, prompt: `${topic} ${store.notes.slice(0, 300)}`, log });
  } catch (err) {
    log('stt', err);
    throw err;
  }
});

ipcMain.handle('translate:start', async (event, { id, text }) => {
  try {
    await llm.translate(store.settings, {
      text,
      onText: (delta) => event.sender.send('translate:delta', { id, text: delta }),
    });
    return { ok: true };
  } catch (err) {
    log('translate', err);
    return { ok: false, error: err.message || String(err) };
  }
});

ipcMain.handle('suggest:start', async (event, { transcript, question }) => {
  if (currentSuggestion) currentSuggestion.abort();
  const controller = new AbortController();
  currentSuggestion = controller;
  try {
    await llm.suggest(store.settings, {
      context: fullContext(),
      transcript,
      question,
      signal: controller.signal,
      onText: (text) => {
        if (!controller.signal.aborted) event.sender.send('suggest:delta', text);
      },
    });
    return { ok: !controller.signal.aborted, aborted: controller.signal.aborted };
  } catch (err) {
    if (controller.signal.aborted) return { ok: false, aborted: true };
    log('suggest', err);
    return { ok: false, error: err.message || String(err) };
  } finally {
    if (currentSuggestion === controller) currentSuggestion = null;
  }
});

// Сквозные клики: курсор отслеживаем сами (forward-события мыши ненадёжны на Windows).
// Кликабельна только верхняя панель, а при открытой панели — всё окно.
const INTERACTIVE_TOP_PX = 40; // только верхняя панель
const RESIZE_CORNER_PX = 22;
let panelOpen = false;
let ignoring = true;

function updateMouseMode() {
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  const p = screen.getCursorScreenPoint();
  const b = win.getBounds();
  const inside = p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
  const z = store.settings.zoom || 1;
  const inCorner = p.x >= b.x + b.width - RESIZE_CORNER_PX * z && p.y >= b.y + b.height - RESIZE_CORNER_PX * z;
  // Во время перетаскивания или растягивания окно всегда принимает мышь: если включить пропуск кликов
  // посреди захвата мыши, Windows может «залипнуть» — клики перестанут доходить до других окон.
  const interactive = lockedInteractive || dragSize !== null || (inside && (panelOpen || inCorner || p.y < b.y + INTERACTIVE_TOP_PX * z));
  if (interactive === !ignoring) return;
  ignoring = !interactive;
  win.setIgnoreMouseEvents(ignoring);
}

ipcMain.on('panel:open', (_e, open) => {
  panelOpen = open;
});

// Размер окна на время перетаскивания: на экранах с масштабом >100% setPosition
// понемногу меняет размер окна, поэтому двигаем через setBounds с зафиксированным размером.
let dragSize = null;

ipcMain.on('window:drag', (_e, phase) => {
  dragSize = phase === 'start' ? win.getSize() : null;
});

ipcMain.on('window:move-by', (_e, dx, dy) => {
  const b = win.getBounds();
  const [width, height] = dragSize || [b.width, b.height];
  win.setBounds({ x: Math.round(b.x + dx), y: Math.round(b.y + dy), width, height });
});

ipcMain.on('window:resize-by', (_e, dw, dh) => {
  const b = win.getBounds();
  const [minW, minH] = win.getMinimumSize();
  win.setBounds({ ...b, width: Math.max(minW, Math.round(b.width + dw)), height: Math.max(minH, Math.round(b.height + dh)) });
});

// ---------- Голоса собеседников ----------

ipcMain.handle('speaker:identify', (_e, wav) => {
  if (!speakers.available()) return null;
  try {
    return speakers.identify(wav, store.settings.voiceThreshold);
  } catch (err) {
    log('speaker', err);
    return null;
  }
});

ipcMain.handle('speaker:reset', () => speakers.reset());

// ---------- Мои реплики ----------
// Каждая моя фраза с контекстом (на что отвечал) копится в «мои реплики.jsonl» — материал для анализа стиля.

function meetingsDir() {
  const dir = path.join(app.getPath('documents'), 'Суфлёр — встречи');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

ipcMain.on('me:line', (_e, entry) => {
  try {
    const { mode, lang } = store.settings;
    fs.appendFileSync(path.join(meetingsDir(), 'мои реплики.jsonl'), JSON.stringify({ ...entry, mode, lang }) + '\n', 'utf8');
  } catch (err) {
    log('me:line', err);
  }
});

// ---------- Лог встречи ----------
// Стенограмма пишется в Документы\Суфлёр — встречи по ходу разговора; после «Стоп» Claude размечает собеседников.

function meetingFile(startedAt) {
  const dir = meetingsDir();
  const d = new Date(startedAt || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  const name = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}.md`;
  return path.join(dir, name);
}

function meetingHeader(startedAt) {
  const { mode, lang } = store.settings;
  return `# Встреча ${new Date(startedAt || Date.now()).toLocaleString('ru-RU')}\n\nРежим: ${mode === 'interview' ? 'собеседование' : 'разговор'}, язык: ${lang.toUpperCase()}\n\n`;
}

function writeRaw(startedAt, lines) {
  const file = meetingFile(startedAt);
  fs.writeFileSync(file, `${meetingHeader(startedAt)}## Стенограмма (как распознано)\n\n${llm.rawLog(lines, store.settings.userName)}\n`, 'utf8');
  return file;
}

ipcMain.on('meeting:autosave', (_e, { startedAt, lines }) => {
  try {
    writeRaw(startedAt, lines);
  } catch (err) {
    log('meeting autosave', err);
  }
});

ipcMain.handle('meeting:save', async (_e, { startedAt, lines }) => {
  const file = writeRaw(startedAt, lines);
  try {
    const pretty = await llm.meetingLog(store.settings, { lines });
    const raw = fs.readFileSync(file, 'utf8').replace(meetingHeader(startedAt), '');
    fs.writeFileSync(file, `${meetingHeader(startedAt)}${pretty}\n\n---\n\n${raw}`, 'utf8');
    // Наблюдения о моём стиле копятся в одном файле — по всем встречам.
    if (lines.some((l) => l.who === 'me')) {
      const notes = await llm.styleNotes(store.settings, { lines });
      fs.appendFileSync(path.join(meetingsDir(), 'мой стиль.md'), `\n\n## ${meetingHeader(startedAt).split('\n')[0].replace('# ', '')} — ${path.basename(file)}\n\n${notes}\n`, 'utf8');
    }
    return { ok: true, path: file };
  } catch (err) {
    log('meeting save', err);
    return { ok: false, path: file, error: err.message || String(err) };
  }
});

ipcMain.on('window:hide', () => win.hide());
ipcMain.on('app:quit', () => app.quit());

// Одна копия: повторный запуск (например, с ярлыка) просто показывает окно.
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => {
  if (win) win.showInactive();
});

app.whenReady().then(() => {
  log('start; log file:', logPath());
  store = loadStore();
  setupSystemAudioCapture();
  createWindow();
  registerShortcuts();
  setInterval(updateMouseMode, 60);
  // Модель грузится в видеопамять заранее, чтобы первая фраза распозналась сразу.
  stt.start(log).catch((err) => log('stt start', err));
  setTimeout(() => {
    try {
      speakers.warm();
    } catch (err) {
      log('speaker warm', err);
    }
  }, 2000);
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  stt.stop();
});
app.on('window-all-closed', () => app.quit());
