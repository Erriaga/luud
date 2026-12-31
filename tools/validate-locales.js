#!/usr/bin/env node
'use strict';

/* ------------------------------------------------------------------
   LUUD — validador dos dicionários estáticos (public/locales.js)

   O português é o idioma-fonte: por isso ele não precisa de regras
   __patterns (o texto original já está em pt). Inglês, espanhol e
   chinês compartilham a MESMA lista de padrões-fonte, cada um com a
   sua tradução. Este validador entende essa diferença esperada e
   falha apenas em problemas reais (chave faltando/sobrando, regra
   inválida, regex quebrada, tradução vazia etc.).
------------------------------------------------------------------ */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const LOCALES_PATH = path.join(__dirname, '..', 'public', 'locales.js');
const REQUIRED_LANGUAGES = ['pt', 'en', 'es', 'zh'];
const SOURCE_LANGUAGE = 'pt';
const INTERNAL_KEYS = new Set(['__patterns', '__fragments']);

function loadLocales(filePath) {
  const target = filePath || LOCALES_PATH;
  const code = fs.readFileSync(target, 'utf8');
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInNewContext(code, sandbox, { filename: path.basename(target) });
  return sandbox.window.LUUD_LOCALES || {};
}

function validateLocales(locales) {
  const errors = [];
  const warnings = [];
  const languages = REQUIRED_LANGUAGES.filter(lang => locales && locales[lang]);
  const keyCounts = {};
  const patternCounts = {};
  const fragmentCounts = {};

  for (const lang of REQUIRED_LANGUAGES) {
    if (!locales || !locales[lang]) {
      errors.push(`Idioma ausente: ${lang}`);
      continue;
    }
    const map = locales[lang];
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      errors.push(`Dicionário inválido em ${lang}`);
      continue;
    }

    const keys = Object.keys(map).filter(key => !INTERNAL_KEYS.has(key));
    keyCounts[lang] = keys.length;

    for (const key of keys) {
      if (typeof map[key] !== 'string' || !map[key].trim()) {
        errors.push(`[${lang}] tradução vazia ou inválida para: ${JSON.stringify(key).slice(0, 80)}`);
      }
    }

    const patterns = map.__patterns === undefined ? [] : map.__patterns;
    if (!Array.isArray(patterns)) {
      errors.push(`[${lang}] __patterns precisa ser um array`);
    } else {
      patternCounts[lang] = patterns.length;
      patterns.forEach((rule, index) => {
        if (!Array.isArray(rule) || rule.length < 2 || typeof rule[0] !== 'string' || typeof rule[1] !== 'string') {
          errors.push(`[${lang}] regra de padrão inválida no índice ${index}`);
          return;
        }
        if (!rule[0]) {
          errors.push(`[${lang}] regex vazia no índice ${index}`);
          return;
        }
        try {
          new RegExp(rule[0]);
        } catch (error) {
          errors.push(`[${lang}] regex inválida no índice ${index}: ${error.message}`);
        }
      });
      if (lang === SOURCE_LANGUAGE && patterns.length > 0) {
        warnings.push(`[${lang}] idioma-fonte com ${patterns.length} padrão(ões): não é necessário, mas é permitido`);
      }
    }

    const fragments = map.__fragments === undefined ? [] : map.__fragments;
    if (!Array.isArray(fragments)) {
      errors.push(`[${lang}] __fragments precisa ser um array`);
    } else {
      fragmentCounts[lang] = fragments.length;
      fragments.forEach((rule, index) => {
        if (!Array.isArray(rule) || rule.length < 2 || typeof rule[0] !== 'string' || typeof rule[1] !== 'string' || !rule[0]) {
          errors.push(`[${lang}] regra de fragmento inválida no índice ${index}`);
        }
      });
    }
  }

  if (locales && locales[SOURCE_LANGUAGE]) {
    const sourceKeys = Object.keys(locales[SOURCE_LANGUAGE]).filter(key => !INTERNAL_KEYS.has(key));
    for (const lang of languages) {
      if (lang === SOURCE_LANGUAGE) continue;
      const map = locales[lang] || {};
      const keys = new Set(Object.keys(map).filter(key => !INTERNAL_KEYS.has(key)));
      const missing = sourceKeys.filter(key => !keys.has(key));
      const extra = [...keys].filter(key => !sourceKeys.includes(key));
      if (missing.length) {
        errors.push(`[${lang}] ${missing.length} chave(s) faltando (ex.: ${missing.slice(0, 3).map(k => JSON.stringify(k).slice(0, 50)).join(', ')})`);
      }
      if (extra.length) {
        errors.push(`[${lang}] ${extra.length} chave(s) sobrando (ex.: ${extra.slice(0, 3).map(k => JSON.stringify(k).slice(0, 50)).join(', ')})`);
      }
    }
  }

  // Inglês, espanhol e chinês compartilham as mesmas regex-fonte.
  const referenceLang = 'en';
  if (locales && locales[referenceLang] && Array.isArray(locales[referenceLang].__patterns)) {
    const referenceSources = locales[referenceLang].__patterns.map(rule => (Array.isArray(rule) ? rule[0] : null));
    for (const lang of languages) {
      if (lang === SOURCE_LANGUAGE || lang === referenceLang) continue;
      const patterns = Array.isArray(locales[lang].__patterns) ? locales[lang].__patterns : [];
      if (patterns.length !== referenceSources.length) {
        errors.push(`[${lang}] possui ${patterns.length} padrão(ões); esperado ${referenceSources.length} (mesma lista de ${referenceLang})`);
        continue;
      }
      const mismatches = referenceSources.filter((source, index) => patterns[index][0] !== source);
      if (mismatches.length) {
        errors.push(`[${lang}] ${mismatches.length} padrão(ões) com regex-fonte diferente de ${referenceLang}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    expected: {
      sourceLanguage: SOURCE_LANGUAGE,
      regexLanguages: ['en', 'es', 'zh'],
      sourceMayHaveZeroPatterns: true
    },
    languages,
    keyCounts,
    patternCounts,
    fragmentCounts,
    errors,
    warnings
  };
}

function validateLocalesFile(filePath) {
  return validateLocales(loadLocales(filePath));
}

if (require.main === module) {
  const jsonMode = process.argv.includes('--json');
  let report;
  try {
    report = validateLocalesFile();
  } catch (error) {
    console.error('Falha ao carregar public/locales.js:', error.message);
    process.exit(1);
  }

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Idiomas: ${report.languages.join(', ')}`);
    console.log('Chaves:', report.keyCounts);
    console.log('Padrões regex:', report.patternCounts, '(esperado: pt sem padrões; en/es/zh com a mesma lista)');
    console.log('Fragmentos:', report.fragmentCounts);
    if (report.warnings.length) {
      console.log('\nAvisos:');
      report.warnings.forEach(warning => console.log(' -', warning));
    }
    if (report.errors.length) {
      console.error(`\n${report.errors.length} erro(s):`);
      report.errors.forEach(error => console.error(' -', error));
      process.exit(1);
    }
    console.log('\nOK: dicionários válidos e com paridade completa.');
  }
}

module.exports = {
  LOCALES_PATH,
  REQUIRED_LANGUAGES,
  loadLocales,
  validateLocales,
  validateLocalesFile
};
