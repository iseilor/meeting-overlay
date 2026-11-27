// Локальное распознавание речи: whisper.cpp (whisper-server, CUDA) на этом компьютере.
// Без ключей и интернета — работает при любом VPN.
const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', 'whisper');
const PORT = 8178;
const URL_BASE = `http://127.0.0.1:${PORT}`;

let proc = null;
let readyPromise = null;

function findFile(dir, name) {
  if (!fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFile(p, name);
      if (found) return found;
    } else if (entry.name.toLowerCase() === name) {
      return p;
    }
  }
  return null;
}

function findModel() {
  const dir = path.join(ROOT, 'models');
  if (!fs.existsSync(dir)) return null;
  const models = fs.readdirSync(dir).filter((f) => f.endsWith('.bin'));
  return models.length ? path.join(dir, models[0]) : null;
}

async function ping() {
  try {
    const res = await fetch(URL_BASE, { signal: AbortSignal.timeout(1000) });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

function start(log) {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    if (await ping()) return; // сервер уже запущен (например, после перезапуска оверлея)
    const exe = findFile(path.join(ROOT, 'bin'), 'whisper-server.exe');
    const model = findModel();
    if (!exe || !model) {
      throw new Error('Не найден локальный Whisper (папка whisper/ с whisper-server.exe и моделью). См. README.');
    }
    proc = spawn(exe, ['-m', model, '--host', '127.0.0.1', '--port', String(PORT), '-l', 'auto'], {
      cwd: path.dirname(exe),
      windowsHide: true,
    });
    proc.stderr.on('data', (d) => log('whisper:', d.toString().trim().slice(0, 300)));
    proc.on('exit', (code) => {
      log('whisper exited', code);
      proc = null;
      readyPromise = null;
    });
    // Загрузка модели в видеопамять занимает несколько секунд.
    for (let i = 0; i < 120; i++) {
      if (await ping()) return;
      if (!proc) throw new Error('Whisper не запустился — подробности в overlay.log');
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('Whisper не ответил за 60 секунд');
  })();
  readyPromise.catch(() => {
    readyPromise = null;
  });
  return readyPromise;
}

function stop() {
  if (proc) proc.kill();
  proc = null;
  readyPromise = null;
  // Сервер мог остаться от прошлого запуска оверлея — гасим любой whisper-server.
  spawnSync('taskkill', ['/F', '/IM', 'whisper-server.exe'], { windowsHide: true });
}

// Сторож: если сервер завис (не отвечает дважды подряд), перезапускаем его.
const REQUEST_TIMEOUT_MS = 10000;
let failures = 0;
let restarting = null;

function restart(log) {
  if (!restarting) {
    log('whisper: не отвечает — перезапускаю');
    stop();
    restarting = start(log).finally(() => {
      restarting = null;
      failures = 0;
    });
  }
  return restarting;
}

// Whisper на тишине/шуме иногда «галлюцинирует» типовыми фразами.
const JUNK = [
  /^продолжение следует/i,
  /субтитр/i,
  /^спасибо за просмотр/i,
  /^thank you( so much)? for watching/i,
  /^thanks for watching/i,
  /^\[.*\]$/,
  /^\(.*\)$/,
  /^[\s.,!?…-]*$/,
];

async function transcribe(wav, { language, prompt, log }) {
  await (restarting || start(log));
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
  form.append('response_format', 'json');
  form.append('language', language || 'auto');
  form.append('temperature', '0');
  form.append('no_timestamps', 'true'); // таймстемпы не нужны — так быстрее
  if (prompt) form.append('prompt', prompt);
  let data;
  try {
    const res = await fetch(`${URL_BASE}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Whisper: HTTP ${res.status}`);
    data = await res.json();
    failures = 0;
  } catch (err) {
    if (++failures >= 2) restart(log).catch((e) => log('whisper restart', e));
    throw new Error('Распознавание не ответило — перезапускаю Whisper, это займёт несколько секунд');
  }
  const text = String(data.text || '').replace(/\s+/g, ' ').trim();
  return JUNK.some((re) => re.test(text)) ? '' : text;
}

module.exports = { start, stop, transcribe };
