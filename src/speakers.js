// Различение собеседников по голосу: отпечаток голоса (speaker embedding, sherpa-onnx + wespeaker)
// для каждой фразы и онлайн-кластеризация — «Собеседник 1», «Собеседник 2», …
// Работает локально на CPU, ~20–50 мс на фразу.
const path = require('path');
const fs = require('fs');

const MODEL = path.join(__dirname, '..', 'whisper', 'speaker', 'wespeaker_en_voxceleb_resnet34_LM.onnx');
const SAMPLE_RATE = 16000;
const MIN_SECONDS = 1.0; // короче — отпечаток ненадёжен, говорящего не определяем
const MAX_WEIGHT = 20; // центр голоса продолжает подстраиваться под новые фразы

let extractor = null;
let voices = []; // { sum: Float32Array, n }

function available() {
  return fs.existsSync(MODEL);
}

function getExtractor() {
  if (!extractor) {
    const sherpa = require('sherpa-onnx-node');
    extractor = new sherpa.SpeakerEmbeddingExtractor({ model: MODEL, numThreads: 2, debug: 0, provider: 'cpu' });
  }
  return extractor;
}

function wavToFloat(wav) {
  // PCM16 моно после чанка «data» (в WAV из оверлея заголовок ровно 44 байта, но ищем честно).
  const bytes = new Uint8Array(wav);
  let start = 44;
  for (let i = 12; i < bytes.length - 8; i++) {
    if (bytes[i] === 0x64 && bytes[i + 1] === 0x61 && bytes[i + 2] === 0x74 && bytes[i + 3] === 0x61) {
      start = i + 8;
      break;
    }
  }
  const pcm = new Int16Array(wav.slice(start, start + ((bytes.length - start) & ~1)));
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
  return out;
}

function normalize(v) {
  let s = 0;
  for (const x of v) s += x * x;
  const k = 1 / (Math.sqrt(s) || 1);
  return v.map((x) => x * k);
}

function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function embed(samples) {
  const ex = getExtractor();
  const stream = ex.createStream();
  stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
  stream.inputFinished();
  if (!ex.isReady(stream)) return null;
  // false — копия вместо внешнего буфера: Electron внешние буферы запрещает.
  return normalize(Float32Array.from(ex.compute(stream, false)));
}

// Возвращает номер собеседника (1, 2, …) или null, если фраза слишком короткая.
function identify(wav, threshold) {
  const samples = wavToFloat(Buffer.from(wav).buffer.slice(0));
  if (samples.length < SAMPLE_RATE * MIN_SECONDS) return null;
  const e = embed(samples);
  if (!e) return null;

  let best = -1;
  let bestSim = -1;
  voices.forEach((v, i) => {
    const sim = cosine(e, normalize(v.sum));
    if (sim > bestSim) {
      bestSim = sim;
      best = i;
    }
  });
  if (best >= 0 && bestSim >= threshold) {
    const v = voices[best];
    const w = Math.min(v.n, MAX_WEIGHT);
    for (let i = 0; i < e.length; i++) v.sum[i] = (v.sum[i] * w) / (w + 1) + e[i] / (w + 1);
    v.n++;
    return best + 1;
  }
  voices.push({ sum: Float32Array.from(e), n: 1 });
  return voices.length;
}

// Загружаем модель заранее, чтобы первая фраза собеседника не ждала ~1 с.
function warm() {
  if (available()) getExtractor();
}

function reset() {
  voices = [];
}

module.exports = { available, identify, reset, warm };
