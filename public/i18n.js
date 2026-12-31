/* ------------------------------------------------------------------
   LUUD — INTERNACIONALIZAÇÃO DO CLIENTE

   O idioma é salvo localmente no dispositivo. A primeira visita usa o
   idioma preferido pelo navegador; depois, a escolha feita no PERFIL
   tem precedência. O servidor continua independente de idioma: os
   textos exibidos são localizados no cliente.

   A troca de idioma acontece na própria SPA, sem recarregar a página:
   cada nó/atributo guarda o texto-fonte original (em português) e o
   dicionário é aplicado de novo sobre essa fonte. Saídas dinâmicas
   produzidas por t()/translateMessage() também são mapeadas de volta
   para a fonte, então listas, modais e mensagens abertas acompanham o
   novo idioma na hora.
------------------------------------------------------------------ */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'luud_language';
  const SUPPORTED_LANGUAGES = ['pt', 'en', 'es', 'zh'];
  const LANGUAGE_META = {
    pt: { html: 'pt-BR', intl: 'pt-BR', gsi: 'pt_BR', label: 'Português' },
    en: { html: 'en', intl: 'en-US', gsi: 'en', label: 'English' },
    es: { html: 'es', intl: 'es-ES', gsi: 'es', label: 'Español' },
    zh: { html: 'zh-Hans', intl: 'zh-CN', gsi: 'zh_CN', label: '简体中文' }
  };

  const localeData = global.LUUD_LOCALES || {};
  const translatedAttributes = ['title', 'placeholder', 'aria-label', 'alt'];
  let currentLanguage = resolveInitialLanguage();
  let originalTitle = null;

  // Memória de tradução por nó/atributo (WeakMap não segura o DOM vivo)
  const textSources = new WeakMap();      // nó de texto -> texto-fonte original
  const textReplacements = new WeakMap(); // nó de texto -> substituições de translateMessage
  const textApplied = new WeakMap();      // nó de texto -> último valor aplicado por nós
  const attrSources = new WeakMap();      // elemento -> Map(atributo -> fonte original)
  const attrApplied = new WeakMap();      // elemento -> Map(atributo -> último valor aplicado)

  // Saídas localizadas -> fonte (por idioma). Permite reconhecer um texto
  // dinâmico já traduzido por t() e voltar ao original ao trocar de idioma.
  const reverseRenders = new Map();
  const MAX_REVERSE_ENTRIES = 6000;

  function normalizeLanguage(value) {
    const language = String(value || '').trim().toLowerCase();
    if (!language) return '';
    if (language.startsWith('pt')) return 'pt';
    if (language.startsWith('en')) return 'en';
    if (language.startsWith('es')) return 'es';
    if (language.startsWith('zh')) return 'zh';
    return '';
  }

  function resolveInitialLanguage() {
    try {
      const stored = normalizeLanguage(localStorage.getItem(STORAGE_KEY));
      if (stored) return stored;
    } catch (error) {
      // O armazenamento pode estar indisponível em modo restrito.
    }

    // Primeira visita: idioma do navegador. Português, espanhol e
    // chinês são usados como estão; qualquer outro idioma (inclusive
    // os sem suporte) cai no inglês. A escolha feita no PERFIL, quando
    // existe, continua tendo precedência (acima).
    const primary = normalizeLanguage(
      (Array.isArray(navigator.languages) && navigator.languages[0]) || navigator.language || ''
    );
    return primary || 'en';
  }

  function getCurrentLanguage() {
    return currentLanguage;
  }

  function getIntlLocale() {
    return (LANGUAGE_META[currentLanguage] || LANGUAGE_META.pt).intl;
  }

  function getGoogleIdentityLocale() {
    return (LANGUAGE_META[currentLanguage] || LANGUAGE_META.pt).gsi;
  }

  function getTranslationMap(language) {
    return localeData[language] || {};
  }

  function applyPatternRules(rules, text) {
    if (!Array.isArray(rules)) return text;
    for (const rule of rules) {
      if (!Array.isArray(rule) || rule.length < 2) continue;
      try {
        const pattern = new RegExp(rule[0]);
        if (pattern.test(text)) return text.replace(pattern, rule[1]);
      } catch (error) {
        // Uma regra inválida não deve interromper a tradução da tela.
      }
    }
    return text;
  }

  function applyFragmentRules(rules, text) {
    if (!Array.isArray(rules)) return text;
    let translated = text;
    for (const rule of rules) {
      if (!Array.isArray(rule) || rule.length < 2 || !rule[0]) continue;
      if (translated.includes(rule[0])) {
        translated = translated.split(rule[0]).join(rule[1]);
      }
    }
    return translated;
  }

  // Tradução pura em um idioma específico (sem registrar no mapa reverso).
  function translateInLanguage(source, replacements, variant, language) {
    if (source === null || source === undefined) return source;
    const text = String(source);
    const map = getTranslationMap(language);
    const variantKey = variant ? `${variant}\u0000${text}` : '';
    let translated = variantKey && Object.prototype.hasOwnProperty.call(map, variantKey)
      ? map[variantKey]
      : Object.prototype.hasOwnProperty.call(map, text)
        ? map[text]
        : text;

    if (translated === text) {
      translated = applyPatternRules(map.__patterns, text);
    }
    if (translated === text) {
      translated = applyFragmentRules(map.__fragments, text);
    }

    if (replacements && typeof replacements === 'object') {
      Object.keys(replacements).forEach(key => {
        translated = translated.split(`{${key}}`).join(String(replacements[key]));
      });
    }
    return translated;
  }

  function reverseMapFor(language) {
    let map = reverseRenders.get(language);
    if (!map) {
      map = new Map();
      reverseRenders.set(language, map);
    }
    return map;
  }

  function rememberRendered(output, source, replacements) {
    const text = String(output === null || output === undefined ? '' : output);
    if (!text || text === String(source === null || source === undefined ? '' : source)) return;
    const map = reverseMapFor(currentLanguage);
    if (map.size >= MAX_REVERSE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    let capturedReplacements = null;
    if (replacements && typeof replacements === 'object') {
      capturedReplacements = {};
      Object.keys(replacements).forEach(key => {
        capturedReplacements[key] = String(replacements[key]);
      });
    }
    map.set(text, {
      source: String(source),
      replacements: capturedReplacements
    });
  }

  function lookupRendered(text, language) {
    const map = reverseRenders.get(language);
    if (!map) return null;
    return map.get(String(text)) || null;
  }

  function translate(source, replacements, variant) {
    if (source === null || source === undefined) return source;
    const output = translateInLanguage(source, replacements, variant, currentLanguage);
    if (typeof output === 'string' && output !== String(source)) {
      rememberRendered(output, source, replacements);
    }
    return output;
  }

  const protectedJsonKeys = new Set([
    'playerName',
    'nickname',
    'email',
    'uid',
    'picture',
    'avatarUrl',
    'opponentName',
    'fromName',
    'leftName',
    'teamName',
    'duoName',
    'creatorName',
    'accountNickname',
    'displayName',
    'fullName',
    'colorName',
    'teamColorName',
    // Conteúdo escrito pelo usuário nunca deve ser traduzido.
    'body',
    'messageBody'
  ]);
  const identityContainers = new Set([
    'players',
    'player',
    'roster',
    'friends',
    'friend',
    'accounts',
    'account',
    'users',
    'user',
    'requests',
    'invites',
    'opponent',
    'opponents',
    'sender',
    'recipient',
    'entrants',
    'participants',
    'members',
    'rounds',
    'leaderboard',
    'rankings',
    'standings',
    'color'
  ]);

  function shouldPreserveJsonString(key, contextKey, parent) {
    if (protectedJsonKeys.has(key)) return true;
    if (key !== 'name') return false;
    if (identityContainers.has(contextKey)) return true;
    if (!parent || typeof parent !== 'object') return false;
    return ['playerName', 'nickname', 'email', 'uid', 'picture', 'avatarUrl', 'slot', 'team']
      .some(field => Object.prototype.hasOwnProperty.call(parent, field));
  }

  function translateJsonValue(value, key, contextKey, parent) {
    if (typeof value === 'string') {
      return shouldPreserveJsonString(key, contextKey, parent) ? value : translate(value);
    }
    if (Array.isArray(value)) {
      return value.map(item => translateJsonValue(item, '', contextKey, value));
    }
    if (value && typeof value === 'object') {
      const result = {};
      Object.keys(value).forEach(childKey => {
        const childContext = identityContainers.has(childKey) ? childKey : contextKey;
        result[childKey] = translateJsonValue(value[childKey], childKey, childContext, value);
      });
      return result;
    }
    return value;
  }

  function translateValue(value) {
    return translateJsonValue(value, '', '', null);
  }

  function shouldSkipElement(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = element.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return true;
    if (tag === 'TEXTAREA') return true;
    return false;
  }

  // O conteúdo digitado em um textarea nunca é traduzido, mas os
  // atributos do campo (placeholder e aria-label) devem ser localizados.
  function shouldSkipAttributeElement(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = element.tagName;
    return tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT';
  }

  function hasTranslationSkip(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    if (element.hasAttribute && element.hasAttribute('data-i18n-skip')) return true;
    return Boolean(element.closest && element.closest('[data-i18n-skip]'));
  }

  function getTranslationVariant(element) {
    if (!element || !element.getAttribute) return '';
    const owner = element.closest && element.closest('[data-i18n-variant]');
    return owner ? owner.getAttribute('data-i18n-variant') || '' : '';
  }

  function preserveWhitespace(sourceRaw, translatedTrimmed) {
    const value = String(sourceRaw || '');
    const leadingLength = value.length - value.trimStart().length;
    const trailingLength = value.length - value.trimEnd().length;
    const leading = leadingLength ? value.slice(0, leadingLength) : '';
    const trailing = trailingLength ? value.slice(value.length - trailingLength) : '';
    return `${leading}${translatedTrimmed}${trailing}`;
  }

  function resolveTextSource(node, raw) {
    if (textApplied.get(node) === raw && textSources.has(node)) {
      return {
        sourceRaw: textSources.get(node),
        replacements: textReplacements.get(node) || null
      };
    }
    const entry = lookupRendered(raw, currentLanguage);
    if (entry) {
      return {
        sourceRaw: entry.source,
        replacements: entry.replacements || null
      };
    }
    return { sourceRaw: raw, replacements: null };
  }

  function translateTextNode(node) {
    if (!node || node.nodeType !== Node.TEXT_NODE) return;
    const parent = node.parentElement;
    if (!parent || shouldSkipElement(parent) || hasTranslationSkip(parent)) return;
    const raw = node.nodeValue || '';
    const trimmed = raw.trim();
    if (!trimmed) return;

    const resolved = resolveTextSource(node, raw);
    const sourceRaw = resolved.sourceRaw;
    const sourceTrimmed = sourceRaw.trim();
    if (!sourceTrimmed) {
      textSources.set(node, sourceRaw);
      textReplacements.set(node, resolved.replacements);
      textApplied.set(node, raw);
      return;
    }

    const variant = getTranslationVariant(parent);
    const translated = translateInLanguage(sourceTrimmed, resolved.replacements, variant, currentLanguage);
    const nextRaw = translated === sourceTrimmed
      ? sourceRaw
      : preserveWhitespace(sourceRaw, translated);

    textSources.set(node, sourceRaw);
    textReplacements.set(node, resolved.replacements);
    textApplied.set(node, nextRaw);
    if (node.nodeValue !== nextRaw) node.nodeValue = nextRaw;
  }

  function translateElementAttribute(element, attribute) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE || shouldSkipAttributeElement(element) || hasTranslationSkip(element)) return;
    if (!element.hasAttribute(attribute)) return;
    const raw = element.getAttribute(attribute) || '';
    const trimmed = raw.trim();
    if (!trimmed) return;

    let sources = attrSources.get(element);
    if (!sources) {
      sources = new Map();
      attrSources.set(element, sources);
    }
    let appliedMap = attrApplied.get(element);
    if (!appliedMap) {
      appliedMap = new Map();
      attrApplied.set(element, appliedMap);
    }

    let sourceRaw;
    if (appliedMap.get(attribute) === raw && sources.has(attribute)) {
      sourceRaw = sources.get(attribute);
    } else {
      const entry = lookupRendered(raw, currentLanguage);
      sourceRaw = entry ? entry.source : raw;
      sources.set(attribute, sourceRaw);
    }

    const variant = getTranslationVariant(element);
    const translated = translateInLanguage(String(sourceRaw).trim(), null, variant, currentLanguage);
    const nextValue = translated === String(sourceRaw).trim()
      ? sourceRaw
      : preserveWhitespace(sourceRaw, translated);

    appliedMap.set(attribute, nextValue);
    if (element.getAttribute(attribute) !== nextValue) {
      element.setAttribute(attribute, nextValue);
    }
  }

  function translateElementAttributes(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return;
    translatedAttributes.forEach(attribute => {
      if (element.hasAttribute(attribute)) translateElementAttribute(element, attribute);
    });
  }

  function translateTree(root) {
    const target = root || document.body;
    if (!target) return;
    if (target.nodeType === Node.TEXT_NODE) {
      translateTextNode(target);
      return;
    }
    if (target.nodeType === Node.ELEMENT_NODE) {
      translateElementAttributes(target);
    }
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      translateTextNode(node);
      node = walker.nextNode();
    }
    const elements = target.querySelectorAll ? target.querySelectorAll('*') : [];
    elements.forEach(translateElementAttributes);
  }

  function installTranslationObserver() {
    if (!global.MutationObserver) return;
    const observer = new MutationObserver(mutations => {
      mutations.forEach(mutation => {
        if (mutation.type === 'characterData') {
          const node = mutation.target;
          if (node && node.nodeValue === textApplied.get(node)) return;
          translateTextNode(node);
          return;
        }
        if (mutation.type === 'attributes') {
          const element = mutation.target;
          const attribute = mutation.attributeName;
          const appliedMap = attrApplied.get(element);
          if (appliedMap && appliedMap.get(attribute) === element.getAttribute(attribute)) return;
          translateElementAttribute(element, attribute);
          return;
        }
        mutation.addedNodes.forEach(node => translateTree(node));
      });
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: translatedAttributes
    });
  }

  function localizeJsonResponse(response) {
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) return response;

    return response.clone().json()
      .then(data => {
        const translated = translateValue(data);
        const headers = new Headers(response.headers);
        headers.set('content-type', 'application/json; charset=utf-8');
        headers.delete('content-length');
        headers.delete('content-encoding');
        return new Response(JSON.stringify(translated), {
          status: response.status,
          statusText: response.statusText,
          headers
        });
      })
      .catch(() => response);
  }

  function installJsonLocalization() {
    if (!global.fetch || global.__luudFetchLocalized) return;
    const originalFetch = global.fetch.bind(global);
    global.fetch = function localizedFetch(input, init) {
      return originalFetch(input, init).then(localizeJsonResponse);
    };
    global.__luudFetchLocalized = true;
  }

  function installNativeDialogLocalization() {
    if (!global.alert || global.__luudDialogsLocalized) return;
    const originalAlert = global.alert.bind(global);
    const originalConfirm = global.confirm.bind(global);
    global.alert = function localizedAlert(message) {
      return originalAlert(typeof message === 'string' ? translate(message) : message);
    };
    global.confirm = function localizedConfirm(message) {
      return originalConfirm(typeof message === 'string' ? translate(message) : message);
    };
    global.__luudDialogsLocalized = true;
  }

  function syncDocumentLanguage() {
    const meta = LANGUAGE_META[currentLanguage] || LANGUAGE_META.pt;
    document.documentElement.lang = meta.html;
    document.documentElement.setAttribute('data-language', currentLanguage);
    if (originalTitle === null) originalTitle = document.title;
    document.title = translateInLanguage(originalTitle, null, '', currentLanguage);
  }

  function installLanguageSelector() {
    const selector = document.getElementById('profile-language-select');
    if (!selector) return;
    selector.value = currentLanguage;
    if (selector.dataset.luudLanguageReady === '1') return;
    selector.dataset.luudLanguageReady = '1';
    selector.addEventListener('change', () => {
      changeLanguage(selector.value);
    });
  }

  function refreshTranslations() {
    syncDocumentLanguage();
    if (document.body) translateTree(document.body);
  }

  function changeLanguage(language) {
    const normalized = normalizeLanguage(language);
    if (!normalized) return currentLanguage;
    const previous = currentLanguage;
    currentLanguage = normalized;
    try {
      localStorage.setItem(STORAGE_KEY, normalized);
    } catch (error) {
      // Se o armazenamento falhar, a troca ainda funciona nesta sessão.
    }
    const selector = document.getElementById('profile-language-select');
    if (selector) selector.value = normalized;
    refreshTranslations();
    if (previous !== normalized) {
      try {
        window.dispatchEvent(new CustomEvent('luud:languagechange', {
          detail: { language: normalized, previousLanguage: previous }
        }));
      } catch (error) {
        // CustomEvent indisponível em ambientes muito antigos.
      }
    }
    return currentLanguage;
  }

  function initialize() {
    currentLanguage = resolveInitialLanguage();
    syncDocumentLanguage();
    translateTree(document.body);
    installTranslationObserver();
    installLanguageSelector();
  }

  global.t = translate;
  global.translateLUUD = translate;
  global.getCurrentLanguage = getCurrentLanguage;
  global.getIntlLocale = getIntlLocale;
  global.getGoogleIdentityLocale = getGoogleIdentityLocale;
  global.changeAppLanguage = changeLanguage;
  global.LUUD_I18N = {
    supportedLanguages: SUPPORTED_LANGUAGES.slice(),
    languageMeta: LANGUAGE_META,
    translate,
    translateValue,
    getCurrentLanguage,
    getIntlLocale,
    getGoogleIdentityLocale,
    changeLanguage,
    refreshTranslations
  };

  installJsonLocalization();
  installNativeDialogLocalization();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initialize);
  } else {
    initialize();
  }
})(window);
