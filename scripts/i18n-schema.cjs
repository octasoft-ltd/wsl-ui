const NON_EN_LOCALES = ['ar', 'de', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'pl', 'pt-BR', 'ru', 'tr', 'uk', 'zh-CN', 'zh-TW'];

// Keep the English keys, plus all forms i18next can request in this locale.
// Each additional form interpolates the same values as the English plural.
function schemaForLocale(english, locale) {
  const categories = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
  function visit(source) {
    const result = {};
    for (const [key, value] of Object.entries(source)) {
      if (key.endsWith('_other') && Object.hasOwn(source, key.replace(/_other$/, '_one'))) {
        for (const category of categories) {
          if (category !== 'one' && category !== 'other') {
            result[key.replace(/_other$/, '_' + category)] = value;
          }
        }
      }
      result[key] = value && typeof value === 'object' ? visit(value) : value;
    }
    return result;
  }
  return visit(english);
}

module.exports = { NON_EN_LOCALES, schemaForLocale };
