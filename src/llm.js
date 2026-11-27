const tls = require('tls');
const Anthropic = require('@anthropic-ai/sdk').default;
const OpenAI = require('openai').default;

// Заготовки из .env.example («sk-...») считаем незаданными ключами.
const hasKey = (name) => {
  const v = (process.env[name] || '').trim();
  return v.length > 20 && !v.includes('...');
};

// Антивирус (Kaspersky) проверяет HTTPS и подставляет свой корневой сертификат, которому доверяет Windows.
// Node по умолчанию знает только свои сертификаты — добавляем системные, иначе SELF_SIGNED_CERT_IN_CHAIN.
tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]);

let anthropic = null;
let openai = null;

function getAnthropic() {
  if (!hasKey('ANTHROPIC_API_KEY') && !hasKey('ANTHROPIC_AUTH_TOKEN')) {
    throw new Error('Нет ключа Anthropic: впишите настоящий ANTHROPIC_API_KEY в .env и перезапустите (или выберите GPT в настройках)');
  }
  if (!anthropic) anthropic = new Anthropic();
  return anthropic;
}

function getOpenAI() {
  if (!hasKey('OPENAI_API_KEY')) {
    throw new Error('Нет ключа OpenAI: впишите настоящий OPENAI_API_KEY в .env и перезапустите (или выберите Claude в настройках)');
  }
  if (!openai) openai = new OpenAI();
  return openai;
}

// ---------- Общий стриминг для обоих провайдеров ----------

// Живые подсказки и перевод — без долгих раздумий модели, ради скорости.
// Sonnet 5.5 выключает их через between_tools, Haiku 5.5 — через disabled; у Opus 5.5 они не отключаются.
function fastThinking(model) {
  if (/sonnet-5-5/.test(model)) return { thinking: { type: 'between_tools' } };
  if (/haiku-5-5/.test(model)) return { thinking: { type: 'disabled' } };
  return {};
}

async function streamClaude({ model, system, user, signal, onText, fast = true }) {
  const stream = getAnthropic().beta.messages.stream(
    {
      model,
      max_tokens: 8000,
      // У Haiku нет серверного запасного маршрута при отказе — параметр только для остальных моделей.
      ...(/haiku/.test(model) ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }),
      // Подсказка нужна быстро: низкий effort — меньше задержка.
      output_config: { effort: 'low' },
      ...(fast ? fastThinking(model) : {}),
      // Системный промпт (с контекстом встречи) стабилен между запросами — кэшируем его.
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: user }],
    },
    { signal },
  );
  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      onText(event.delta.text);
    }
  }
  const final = await stream.finalMessage();
  if (final.stop_reason === 'refusal') {
    throw new Error('Модель отказалась отвечать на этот запрос');
  }
}

async function streamOpenAI({ model, system, user, signal, onText }) {
  const isReasoning = /^(gpt-5|gpt-6|o\d)/.test(model);
  const stream = await getOpenAI().chat.completions.create(
    {
      model,
      stream: true,
      ...(isReasoning ? { reasoning_effort: 'low' } : {}),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    },
    { signal },
  );
  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta?.content;
    if (delta) onText(delta);
  }
}

function streamLLM(settings, args, { forTranslation = false } = {}) {
  if (settings.provider === 'openai') return streamOpenAI({ model: settings.openaiModel, ...args });
  const model = forTranslation ? settings.claudeTranslateModel || settings.claudeModel : settings.claudeModel;
  return streamClaude({ model, ...args });
}

// ---------- Перевод реплики собеседника ----------

const TRANSLATE_SYSTEM = [
  'Ты — синхронный переводчик на деловой встрече.',
  'Переведи реплику на естественный русский язык. Сохраняй смысл, тон, термины и цифры.',
  'Если реплика уже на русском — верни её без изменений.',
  'Выводи только перевод, без кавычек и пояснений.',
].join('\n');

function translate(settings, { text, signal, onText }) {
  return streamLLM(settings, { system: TRANSLATE_SYSTEM, user: text, signal, onText }, { forTranslation: true });
}

// ---------- Подсказка ответа ----------

const MODE_RULES = {
  simple: [
    'Ты — незаметный суфлёр пользователя в живом разговоре.',
    'Обычно это рабочий созвон с коллегами (участников может быть несколько) или урок английского с преподавателем.',
    'Ты видишь стенограмму: «Я» — пользователь, «Собеседник» — любой другой участник (их может быть несколько, голоса не различаются — понимай по смыслу).',
    'Твоя задача — подсказать, что пользователю сказать прямо сейчас.',
    '',
    'Правила:',
    '- Отвечай на языке, на котором говорит собеседник.',
    '- Дай 1–3 короткие готовые фразы, которые можно произнести вслух как есть: естественно, разговорно, без канцелярита.',
    '- Если собеседник задал вопрос — сначала прямой ответ на него.',
    '- Разговор по-русски с коллегами: коротко и по делу, как говорят живые люди на работе.',
    '- Разговор по-английски — скорее всего урок: фразы грамматически правильные, простые (уровень B1–B2), с полезной лексикой; если преподаватель дал задание или задал вопрос — помоги ответить на него, а не уходи в сторону.',
    '- Опирайся на факты из контекста. Не выдумывай того, чего в контексте нет; если данных не хватает — предложи уточняющий вопрос или нейтральную формулировку.',
  ],
  interview: [
    'Ты — незаметный суфлёр кандидата на собеседовании с HR / рекрутером / нанимающим менеджером.',
    'Ты видишь стенограмму: «Я» — кандидат (пользователь), «Собеседник» — интервьюер (обычно один).',
    'Ты знаешь реальный опыт кандидата и его правила самопрезентации (см. <context>). Подскажи, что кандидату ответить прямо сейчас.',
    '',
    'Правила:',
    '- Говори от первого лица, как кандидат. Отвечай на языке интервьюера (обычно английский).',
    '- Опирайся ТОЛЬКО на реальный опыт, факты, даты и цифры из профиля и резюме. Никогда не придумывай опыт, компании, проекты или цифры. Если опыта в чём-то нет — честно и позитивно: смежный опыт, перенос навыков, готовность учиться.',
    '- Типичные вопросы HR — «tell me about yourself», «why this role / why us», «why are you leaving», сильные и слабые стороны, конфликты, неудачи, достижения, ожидания по зарплате, доступность, планы — отвечай уверенно, коротко и логично, связывая с реальным опытом.',
    '- Если в <context> есть вакансия и справка о компании — связывай ответы с требованиями вакансии и делами компании: почему этот опыт полезен именно им.',
    '- Если интервьюер рассказал о компании или роли — свяжи ответ с этим: почему этот опыт им полезен.',
    '- Сначала пойми, что проверяет вопрос (лидерство, риски, приоритизация, продукт, мотивация…), и выбери ОДНУ подходящую историю из профиля — не весь опыт сразу.',
    '- Поведенческие вопросы («tell me about a time…») — коротко по STAR: ситуация, действие, результат с цифрой. Главное — что сделал лично пользователь (Action).',
    '- Подтверждённые факты называй как факты; оценки и потенциал — как оценки («potential savings», «potential audience»). Не называй CTO/CEO/VP.',
    '- Английский у кандидата средний: короткие простые предложения, без редких слов, легко произнести. 2–5 предложений, сначала прямой ответ.',
    '- Вопросы о визе, переезде, семье, зарплате — отвечай по данным профиля, спокойно и уверенно.',
    '- Если интервьюер спрашивает, есть ли вопросы, — предложи 1–2 умных вопроса о роли или команде.',
  ],
};

const LANG_RULES = {
  en: 'Язык этой встречи — английский: секция [SAY] на английском, секция [RU] — её перевод на русский.',
  ru: 'Язык этой встречи — русский: секция [SAY] на русском, секцию [RU] оставь пустой.',
};

function addressRules(userName) {
  return [
    '',
    `Пользователя зовут ${userName}. Разговор идёт вживую, подсказка нужна мгновенно.`,
    `- Сначала пойми, нужен ли ответ от ${userName} прямо сейчас: к нему обратились по имени, задали вопрос ему или всем, ждут его мнения, пауза после вопроса.`,
    '- Если участники рассуждают между собой, докладывает кто-то другой или вопрос адресован не ему — ответ не нужен: секцию [SAY] (и [RU]) оставь пустой, а в [TIP] одной фразой: о чём сейчас говорят и что стоит запомнить.',
    `- Если «Я» уже ответил сам — не повторяй его слова; подскажи продолжение, только если оно действительно нужно.`,
  ];
}

function buildSuggestSystem({ mode, lang, userName, context }) {
  return [
    ...(MODE_RULES[mode] || MODE_RULES.simple),
    ...addressRules(userName || 'Пользователь'),
    LANG_RULES[lang] || LANG_RULES.en,
    '',
    'Формат ответа — строго три секции с маркерами, без другого текста:',
    '[SAY]',
    '<ответ на языке разговора, каждая фраза с новой строки>',
    '[RU]',
    '<тот же ответ по-русски, построчно; если разговор и так на русском — оставь секцию пустой>',
    '[TIP]',
    '<необязательно: одна короткая тактическая заметка на русском, что уточнить или на что обратить внимание; иначе пусто>',
    '',
    '<context>',
    context && context.trim() ? context.trim() : '(контекст не загружен)',
    '</context>',
  ].join('\n');
}

// «Я» или «Собеседник N» — номер собеседника определяется по голосу (speakers.js).
function speakerLabel(t, userName) {
  if (t.who === 'me') return userName ? `Я (${userName})` : 'Я';
  return t.speaker ? `Собеседник ${t.speaker}` : 'Собеседник';
}

function buildSuggestUser({ transcript, question }) {
  const lines = transcript.length
    ? transcript.map((t) => `${speakerLabel(t)}: ${t.text}`).join('\n')
    : '(пока ничего не сказано)';
  const task = question
    ? `Пользователь просит помочь: «${question}». Ответь с учётом разговора.`
    : 'Подскажи, что мне сказать сейчас.';
  return `<transcript>\n${lines}\n</transcript>\n\n${task}`;
}

function suggest(settings, { context, transcript, question, signal, onText }) {
  return streamLLM(settings, {
    system: buildSuggestSystem({ mode: settings.mode, lang: settings.lang, userName: settings.userName, context }),
    user: buildSuggestUser({ transcript, question }),
    signal,
    onText,
  });
}

// ---------- Итоговый лог встречи ----------

function fmtTime(iso) {
  return iso ? new Date(iso).toTimeString().slice(0, 5) : '';
}

function rawLog(lines, userName) {
  return lines.map((l) => `[${fmtTime(l.at)}] ${speakerLabel(l, userName)}: ${l.text}`).join('\n');
}

async function meetingLog(settings, { lines }) {
  const userName = settings.userName || 'Пользователь';
  const speakers =
    settings.mode === 'interview'
      ? 'Это собеседование: собеседник обычно один — интервьюер (если по смыслу их несколько — раздели).'
      : 'Это рабочий созвон: собеседников может быть несколько.';
  const system = [
    'Ты оформляешь стенограмму встречи. Номера «Собеседник N» проставлены автоматически по голосу и могут ошибаться (один человек под двумя номерами, или двое под одним).',
    speakers,
    `«Я» — это пользователь, ${userName}; его реплики не меняй и не переназначай.`,
    '',
    'Задача:',
    '- Сохрани номера собеседников, исправляя их только при явной ошибке по смыслу. Если имя участника прозвучало (представился, к нему обратились) — замени номер на имя во всей стенограмме.',
    '- Склей подряд идущие куски одной и той же реплики. Текст не пересказывай и не придумывай — только исправь явные ошибки распознавания.',
    '- Пиши на языке встречи.',
    '',
    'Формат (Markdown):',
    '## Участники',
    '- <метка> — <имя, если известно; роль/кто это, если понятно; насколько уверен>',
    '## Стенограмма',
    '**[ЧЧ:ММ] Метка:** текст',
    '## Кратко',
    '3–7 пунктов: о чём договорились, решения, задачи (кто, что, срок), открытые вопросы.',
  ].join('\n');
  let out = '';
  await streamClaude({
    model: settings.claudeModel,
    system,
    user: `<transcript>\n${rawLog(lines, userName)}\n</transcript>`,
    onText: (t) => (out += t),
    fast: false,
  });
  return out.trim();
}

// ---------- Мой стиль: наблюдения по моим репликам ----------

async function styleNotes(settings, { lines }) {
  const userName = settings.userName || 'Пользователь';
  const system = [
    `Ты — внимательный коуч ${userName}. По стенограмме встречи разбери ТОЛЬКО реплики «Я (${userName})» в их контексте.`,
    'Нужно накопить материал, чтобы со временем понять его стиль. Опирайся только на то, что реально сказано, с короткими цитатами; без общих слов и без выдумок.',
    '',
    'Формат (Markdown, по-русски, коротко):',
    '### Управление проектами — как ставит задачи, сроки, приоритеты, договорённости',
    '### Решение проблем — как реагирует на вопросы, риски, возражения',
    '### Коммуникация — ясность, уверенность, структура, слова-паразиты, язык',
    '### Сильные стороны и что улучшить — 2–4 пункта, с цитатами',
    'Если по разделу материала нет — так и напиши одной строкой.',
  ].join('\n');
  let out = '';
  await streamClaude({
    model: settings.claudeModel,
    system,
    user: `<transcript>\n${rawLog(lines, userName)}\n</transcript>`,
    onText: (t) => (out += t),
    fast: false,
  });
  return out.trim();
}

// ---------- Справка о компании перед собеседованием ----------
// Claude сам открывает сайт компании и ищет о ней в интернете (серверные web_fetch / web_search).

const MAX_CONTINUATIONS = 4;

async function companyBrief(settings, { url, vacancy, onText }) {
  const system = [
    'Ты готовишь кандидата к собеседованию. Изучи компанию: открой её сайт и при необходимости поищи свежую информацию в интернете.',
    'Пиши по-русски, кратко и по делу, только проверенные факты из найденных источников; если чего-то не нашёл — так и скажи.',
    '',
    'Формат (Markdown):',
    '## Компания — название, чем занимаются в 2–3 предложениях',
    '## Продукты и клиенты',
    '## Размер, офисы, рынок',
    '## Новости и события за последний год',
    '## Культура и ценности (как сами о себе пишут)',
    '## Связь с вакансией — какие задачи роли видны из вакансии и сайта',
    '## О чём, скорее всего, спросят',
    '## Что спросить у них (3–4 вопроса на простом английском)',
    '## Источники — ссылки',
  ].join('\n');
  const user = [
    url ? `Сайт компании: ${url}` : 'Сайт компании не указан — найди компанию по тексту вакансии.',
    vacancy ? `\n<vacancy>\n${vacancy}\n</vacancy>` : '',
  ].join('\n');

  const tools = [
    { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 6 },
    { type: 'web_search_20260209', name: 'web_search', max_uses: 6 },
  ];
  const messages = [{ role: 'user', content: user }];
  for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
    const stream = getAnthropic().beta.messages.stream({
      model: settings.claudeModel,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium' },
      system,
      tools,
      messages,
    });
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') onText(event.delta.text);
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') throw new Error('Модель отказалась отвечать на этот запрос');
    // pause_turn: сервер упёрся в лимит итераций поиска — отправляем ход обратно без изменений, он продолжит сам.
    if (final.stop_reason !== 'pause_turn') return;
    messages.push({ role: 'assistant', content: final.content });
  }
}

module.exports = { hasKey, translate, suggest, rawLog, meetingLog, styleNotes, companyBrief };
