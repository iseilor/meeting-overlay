// Контекст собеседования (папка context/): правила, мой профиль, вакансия и справка о компании.
// Всё правится в оверлее (📄); в подсказки идёт только в режиме «Собеседование».
const path = require('path');
const fs = require('fs');

const DIR = path.join(__dirname, '..', 'context');
const FILES = {
  profile: path.join(DIR, 'my-profile.md'),
  rules: path.join(DIR, 'rules.md'),
  vacancy: path.join(DIR, 'vacancy.md'),
  company: path.join(DIR, 'company.md'),
};

function read(kind) {
  try {
    return fs.readFileSync(FILES[kind], 'utf8');
  } catch {
    return '';
  }
}

function save(kind, text) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILES[kind], text, 'utf8');
}

function candidateContext() {
  const vacancy = read('vacancy').trim();
  const company = read('company').trim();
  return [
    read('rules'),
    read('profile'),
    vacancy && `## Вакансия, на которую собеседование\n${vacancy}`,
    company && `## Справка о компании\n${company}`,
  ]
    .filter(Boolean)
    .join('\n\n---\n\n');
}

module.exports = { read, save, candidateContext };
