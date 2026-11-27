// Захват аудио и нарезка на фразы по паузам (простой VAD по громкости).
// Пока человек говорит, каждые PARTIAL_MS отдаём накопленный кусок (onPartial) — слова видны на лету;
// в конце фразы отдаём её целиком (onSegment). Всё в WAV 16 кГц моно — формат Whisper.

const SAMPLE_RATE = 16000;
const FRAME = 1024; // 64 мс
const PREROLL_FRAMES = 5; // сохраняем начало фразы до срабатывания порога
const SILENCE_MS = 700; // пауза, после которой фраза считается законченной (по умолчанию)
const MIN_SPEECH_MS = 300;
const MAX_SEGMENT_MS = 25000;
const PARTIAL_MS = 700;

class SpeechSegmenter {
  constructor(stream, { getThreshold, onLevel, onSpeechStart, onPartial, onSegment, silenceMs = SILENCE_MS }) {
    this.stream = stream;
    this.ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    this.source = this.ctx.createMediaStreamSource(stream);
    this.proc = this.ctx.createScriptProcessor(FRAME, 1, 1);

    let preroll = [];
    let chunks = [];
    let speaking = false;
    let speechMs = 0;
    let silentMs = 0;
    let sincePartialMs = 0;
    let segmentId = 0;
    const frameMs = (FRAME / SAMPLE_RATE) * 1000;

    const finish = () => {
      speaking = false;
      if (speechMs >= MIN_SPEECH_MS) onSegment(segmentId, encodeWav(chunks));
      else onSegment(segmentId, null);
      chunks = [];
    };
    this.finish = () => speaking && finish();

    this.proc.onaudioprocess = (e) => {
      const data = new Float32Array(e.inputBuffer.getChannelData(0));
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      const loud = rms > getThreshold();
      onLevel(rms);

      if (!speaking) {
        preroll.push(data);
        if (preroll.length > PREROLL_FRAMES) preroll.shift();
        if (!loud) return;
        speaking = true;
        segmentId++;
        chunks = preroll;
        preroll = [];
        speechMs = 0;
        silentMs = 0;
        sincePartialMs = 0;
        onSpeechStart(segmentId);
        return;
      }

      chunks.push(data);
      if (loud) {
        speechMs += frameMs;
        silentMs = 0;
      } else {
        silentMs += frameMs;
      }
      sincePartialMs += frameMs;

      if (silentMs >= silenceMs || chunks.length * frameMs >= MAX_SEGMENT_MS) {
        finish();
      } else if (sincePartialMs >= PARTIAL_MS && speechMs >= MIN_SPEECH_MS) {
        sincePartialMs = 0;
        onPartial(segmentId, () => encodeWav(chunks));
      }
    };

    this.source.connect(this.proc);
    // ScriptProcessor работает только будучи подключённым к выходу; глушим звук.
    this.mute = this.ctx.createGain();
    this.mute.gain.value = 0;
    this.proc.connect(this.mute);
    this.mute.connect(this.ctx.destination);
  }

  stop() {
    this.finish();
    this.proc.disconnect();
    this.source.disconnect();
    this.stream.getTracks().forEach((t) => t.stop());
    this.ctx.close();
  }
}

function encodeWav(chunks) {
  const length = chunks.reduce((n, c) => n + c.length, 0);
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, length * 2, true);
  let off = 44;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++, off += 2) {
      const s = Math.max(-1, Math.min(1, chunk[i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
  }
  return buffer;
}

async function getMicStream() {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
}

async function getSystemAudioStream() {
  // main.js отвечает на getDisplayMedia системным звуком (loopback); видео сразу выключаем.
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  stream.getVideoTracks().forEach((t) => t.stop());
  if (!stream.getAudioTracks().length) throw new Error('Системный звук недоступен');
  return new MediaStream(stream.getAudioTracks());
}

window.Audio2Text = { SpeechSegmenter, getMicStream, getSystemAudioStream };
