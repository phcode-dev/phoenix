/*
 * GNU AGPL-3.0 License
 *
 * Copyright (c) 2022 - present core.ai . All rights reserved.
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License
 * for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see https://opensource.org/licenses/AGPL-3.0.
 *
 */

/* eslint-env node */
const fs = require('fs');
const path = require('path');
const CORE_AI_TRANSLATE_API_KEY = process.env.CORE_AI_TRANSLATE_API_KEY;
// The hosted core.ai translation service is gone, so there is no default: a service has to be named to translate.
const CORE_AI_TRANSLATE_URL = process.env.CORE_AI_TRANSLATE_URL;
const os = require('os');

// A global accumulator object initialized to zero
const globalUtilizationMetrics = {
    tokens: {
        prompt: 0,
        candidates: 0,
        cachedContent: 0,
        total: 0
    },
    characters: {
        input: 0,
        output: 0
    },
    costs: {
        input: 0,
        output: 0,
        total: 0,
        currency: "USD"// or set once, if you always expect the same currency
    }
};

/**
 * Aggregate the utilization metrics from a single object into a global accumulator.
 * @param {object} obj - An object with `utilizationMetrics` (tokens, characters, costs).
 * @returns {object} The updated global utilization metrics.
 */
function aggregateUtilizationMetrics(obj) {
    if (!obj || !obj.utilizationMetrics) {
        console.warn("Object missing 'utilizationMetrics' field, nothing to aggregate.");
        return globalUtilizationMetrics;
    }

    const { tokens, characters, costs } = obj.utilizationMetrics;

    // Safely add tokens
    if (tokens) {
        globalUtilizationMetrics.tokens.prompt += tokens.prompt || 0;
        globalUtilizationMetrics.tokens.candidates += tokens.candidates || 0;
        globalUtilizationMetrics.tokens.cachedContent += tokens.cachedContent || 0;
        globalUtilizationMetrics.tokens.total += tokens.total || 0;
    }

    // Safely add characters
    if (characters) {
        globalUtilizationMetrics.characters.input += characters.input || 0;
        globalUtilizationMetrics.characters.output += characters.output || 0;
    }

    // Safely add costs
    if (costs) {
        globalUtilizationMetrics.costs.input += costs.input || 0;
        globalUtilizationMetrics.costs.output += costs.output || 0;
        globalUtilizationMetrics.costs.total += costs.total || 0;
        // currency is assumed to remain consistent; you could also check or update it if needed
    }

    return globalUtilizationMetrics;
}

const translationContext =
`This is a bunch of strings extracted from a JavaScript file used to develop our product with is a text editor.
Some strings may have HTML or templates(mustache library used).
The brand name "Phoenix Pro" must remain in English and should never be translated.
Please translate these strings accurately.
`;

function getTranslationrequest(stringsToTranslate, lang) {
    return {
        translationContext: translationContext,
        "source": stringsToTranslate,
        "provider": "vertex",
        "sourceContext": {
            // this is currently unused. you can provide context specific to the key in the source to give the AI
            // additional context about the key for translation.
        },
        translationTargets: [lang] // multiple langs can be given here to translate at a time, for now using only one
    };
}

/**
 * Send the translation payload to the configured service, with credentials when supplied.
 *
 * @param {object} apiInput - The translation payload object.
 * @returns {Promise<any>} The JSON-parsed response from the API.
 */
async function getTranslation(apiInput) {
    if (!CORE_AI_TRANSLATE_URL) {
        throw new Error("No translation service: run `npm run translateLocal`, or set CORE_AI_TRANSLATE_URL for another one. " +
            "To only list what is not translated, run `npm run reportMissingTranslations`.");
    }
    const headers = { "Content-Type": "application/json" };
    if (CORE_AI_TRANSLATE_API_KEY) {
        headers.authorization = `Basic ${CORE_AI_TRANSLATE_API_KEY}`;
    }
    try {
        const response = await fetch(CORE_AI_TRANSLATE_URL, {
            method: "POST",
            headers: headers,
            body: JSON.stringify(apiInput)
        });

        if (!response.ok) {
            throw new Error(`Request failed with status ${response.status}`);
        }

        // Parse and return the JSON response
        const data = await response.json();
        return data;
    } catch (error) {
        console.error("Error translating:", error);
        throw error;
    }
}

function _getAllNLSFolders(nlsDir) {
    let names = fs.readdirSync(nlsDir);
    let nlsFolders =[];
    for(let name of names){
        let stat = fs.statSync(path.join(nlsDir, name));
        if(stat.isDirectory()){
            nlsFolders.push(name);
        }
    }
    return nlsFolders;
}

let requireDefinedStrings;
global.define = function (jsonObj) {
    requireDefinedStrings = jsonObj;
};
require("../src/nls/root/strings");
let rootStrings = requireDefinedStrings;

function _getJson(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
        console.log(`error reading ${filePath}, defaulting to {}`);
        return {};
    }
}

const FILE_HEADER = `/*
 * GNU AGPL-3.0 License
 *
 * Copyright (c) 2021 - present core.ai . All rights reserved.
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License
 * for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see https://opensource.org/licenses/AGPL-3.0.
 *
 */

define(`,
    FILE_FOOTER = ');';

function _isTranslatableKey(key, sourceStrings) {
    const doNotTranslateDirective = '_DO_NOT_TRANSLATE';
    const translationDisabledForKey = `${key}${doNotTranslateDirective}`;
    if(key.endsWith(doNotTranslateDirective) || sourceStrings[translationDisabledForKey] === 'true'){
        return false;
    }
    return true;
}

async function coreAiTranslate(stringsToTranslate, lang, errorsFile) {
    if(!Object.keys(stringsToTranslate).length){
        return {};
    }
    const translationRequest = getTranslationrequest(stringsToTranslate, lang);
    const translations = await getTranslation(translationRequest);
    aggregateUtilizationMetrics(translations);
    console.log("Translation output:  ", JSON.stringify(translations, null, 4));
    console.log("Aggregate utilization metrics: ", JSON.stringify(globalUtilizationMetrics, null, 4));
    if(translations.failedLanguages.length){
        const errorStr = `Error translating ${lang}. it has failures `;
        console.error(errorStr);
        fs.writeFileSync(errorsFile, errorStr);
        // this is oke to continue in case of partial translations.
    }
    let translationForLanguage = translations.translations[lang];
    if(!translationForLanguage) {
        lang = lang.replaceAll("-", "_"); // pt_br and pt-br are same. maybe check output for the same
        translationForLanguage = translations.translations[lang];
    }
    if(!translationForLanguage){
        const errorStr = `Error translating. AI response doesnt have the language ${lang} translated!`;
        console.error(errorStr);
        fs.writeFileSync(errorsFile, errorStr);
        return {};
    }
    return translationForLanguage;
}

function shallowEqual(obj1, obj2) {
    // Check if both have the same number of keys:
    const keys1 = Object.keys(obj1);
    const keys2 = Object.keys(obj2);
    if (keys1.length !== keys2.length) {
        return false;
    }

    // Check if all corresponding values match:
    for (const key of keys1) {
        if (obj1[key] !== obj2[key]) {
            return false;
        }
    }

    return true;
}

/**
 * Returns a new object whose keys are sorted in ascending order.
 *
 * @param {Object} obj - The object to sort by keys.
 * @returns {Object} sortedObj - A new object with sorted keys.
 */
function getSortedObject(obj) {
    const sortedObj = {};
    // Gather all keys, sort them, then build the new object in that order
    const sortedKeys = Object.keys(obj).sort();
    for (const key of sortedKeys) {
        sortedObj[key] = obj[key];
    }
    return sortedObj;
}

/**
 * Works out, without translating or writing anything, what a locale has and what it still needs.
 * A string needs translating when it is new, when its English text changed since the last translation pass, or
 * when the locale has no text for it, and no expert translation covers it.
 *
 * @param {string} lang - locale code
 * @param {object} config - { nlsDir, sourceStrings, format }
 * @return {{localeStringsJS: object, lastTranslated: object, translations: object,
 *     updatedLastTranslatedJSON: object, pendingTranslate: object, changedKeys: string[]}} `pendingTranslate` maps
 *     each key that needs translating to its English text; `changedKeys` are those of them that were translated
 *     before from another English text.
 * @private
 */
function _getLangState(lang, config) {
    const { nlsDir, sourceStrings, format } = config;
    const langDir = path.join(nlsDir, lang);

    const expertTranslations = _getJson(path.join(langDir, 'expertTranslations.json'));
    const lastTranslated = _getJson(path.join(langDir, 'lastTranslated.json'));

    let localeStringsJS;
    if (format === 'json') {
        localeStringsJS = _getJson(path.join(langDir, 'strings.json'));
    } else {
        // a module that is already loaded would not call define() again and leave another locale's strings here
        const stringsModule = require.resolve(path.resolve(langDir, 'strings'));
        delete require.cache[stringsModule];
        require(stringsModule);
        localeStringsJS = requireDefinedStrings;
    }

    const translations = {}, updatedLastTranslatedJSON = {}, pendingTranslate = {}, changedKeys = [];
    for(let rootKey of Object.keys(sourceStrings)){
        if(!_isTranslatableKey(rootKey, sourceStrings)){
            continue; // move on to next string
        }
        let englishStringToTranslate = sourceStrings[rootKey];
        let lastTranslatedEnglishString = lastTranslated[rootKey];
        if(englishStringToTranslate === lastTranslatedEnglishString){
            // we have already translated this in the last pass.
            // Load expert translation if there is one else we don't need to translate, use existing translation as is.
            translations[rootKey] = expertTranslations[englishStringToTranslate] || localeStringsJS[rootKey];
            if(translations[rootKey]){
                updatedLastTranslatedJSON[rootKey] = englishStringToTranslate;
            } else {
                // we dont have a last local translation in locale strings.js file to use. this cannot happen
                // except in a translation reset pass where we delete all translations and restart like when we moved
                // to core.ai auto translate.
                pendingTranslate[rootKey] = englishStringToTranslate;
            }
        } else {
            // this is a new english string or there is a string change.
            if(expertTranslations[englishStringToTranslate]){
                // prefer expert translations over machine translations
                translations[rootKey] = expertTranslations[englishStringToTranslate];
                updatedLastTranslatedJSON[rootKey] = englishStringToTranslate;
            } else {
                pendingTranslate[rootKey] = englishStringToTranslate;
                if(lastTranslatedEnglishString !== undefined){
                    changedKeys.push(rootKey);
                }
            }
        }
    }
    return { localeStringsJS, lastTranslated, translations, updatedLastTranslatedJSON, pendingTranslate, changedKeys };
}

/**
 * Auto translations scans the following files to determine which strings have changed and needs to be translated:
 * 1. nls/<lang>/lastTranslated.json holds the last root english strings that was automatically translated. This will be
 * used to compare with the current `root/strings.js`. We can determine which strings have changed from the last locale
 * translation done and translate only those changed strings.
 * 2. `expertTranslations.json` is a dictionary from english string to locale string that can be used to provide manual
 * expert translations. When translating, we will check for an available translation in the expert translation json
 * before calling google/aws translate. This file is also auto updated when someone provides a translation override
 * in a specific locale.
 *
 * ## How we translate
 * First we deduce if there are any manual translations done in `<locale>/strings.js` as users can explicitly provide
 * translations like these: https://github.com/phcode-dev/phoenix/pull/588 .
 * Then, we figure out the changed strings that needs translation by comparing `root/strings.js` with
 * `<lang>/lastTranslated.json`. Then we translate with aws/google translate.
 *
 * Finally, we update all the autogenerated translations to disk.
 *
 * @param {string} lang - locale code
 * @param {object} config - { nlsDir, sourceStrings, format, errorsFile }
 * @return {Promise<void>}
 * @private
 */
async function _processLang(lang, config) {
    if(lang === 'root'){
        return;
    }
    const { nlsDir, sourceStrings, format, errorsFile } = config;
    const langDir = path.join(nlsDir, lang);
    const { localeStringsJS, lastTranslated, translations, updatedLastTranslatedJSON,
        pendingTranslate } = _getLangState(lang, config);
    //let translatedText = await _translateString(englishStringToTranslate, lang);
    console.log(`Translating ${Object.keys(pendingTranslate).length} strings to`, lang);
    const aiTranslations = await coreAiTranslate(pendingTranslate, lang, errorsFile);
    const allRootKeys = new Set(Object.keys(sourceStrings));
    for(let rootKey of Object.keys(pendingTranslate)){
        if(!allRootKeys.has(rootKey)){
            // AI hallucinated a root key?
            const errorStr = `AI translated for a root key that doesnt exist!!! in ${lang}: ${rootKey} \nTranslation: ${aiTranslations[rootKey]}`;
            console.error(errorStr);
            fs.writeFileSync(errorsFile, errorStr);
            continue;
        }
        let englishStringToTranslate = sourceStrings[rootKey];
        const translatedText = aiTranslations[rootKey];
        if(translatedText){
            translations[rootKey] = translatedText;
            updatedLastTranslatedJSON[rootKey] = englishStringToTranslate;
        }
    }
    // now detect any keys that has not yet been translated
    const allKeys = Object.keys(sourceStrings).filter(k => _isTranslatableKey(k, sourceStrings));
    const translatedKeys = Object.keys(translations);
    const notTranslated = allKeys.filter(key => !translatedKeys.includes(key));
    if(notTranslated.length){
        const errorStr = `Some strings not translated in ${lang}\n${notTranslated}`;
        console.error(errorStr);
        fs.writeFileSync(errorsFile, errorStr);
    }

    if (format === 'json') {
        // Write plain JSON
        if(!shallowEqual(translations, localeStringsJS)){
            fs.writeFileSync(path.join(langDir, 'strings.json'),
                JSON.stringify(translations, null, 2));
        }
    } else {
        // Write define()-wrapped JS
        let translatedStringsJSON = JSON.stringify(translations, null, 2);
        let fileToWrite = `${FILE_HEADER}${translatedStringsJSON}${FILE_FOOTER}`;
        if(!shallowEqual(translations, localeStringsJS)){
            fs.writeFileSync(path.join(langDir, 'strings.js'), fileToWrite);
        }
    }
    if(!shallowEqual(updatedLastTranslatedJSON, lastTranslated)){
        const sortedList = getSortedObject(updatedLastTranslatedJSON);
        fs.writeFileSync(path.join(langDir, 'lastTranslated.json'),
            JSON.stringify(sortedList, null, 2));
    }
}

// ---- Phoenix NLS translation ----

/** Translate Phoenix locales through the configured service, propagating request failures to Gulp.
 * @return {Promise<void>} Resolves when all Phoenix locales have been processed.
 */
async function translate() {
    console.log("Using translation service:", CORE_AI_TRANSLATE_URL);
    const nlsDir = 'src/nls';
    const langs = _getAllNLSFolders(nlsDir);
    console.log(langs);
    const config = {
        nlsDir,
        sourceStrings: rootStrings,
        format: 'js',
        errorsFile: 'src/nls/errors.txt'
    };
    for (const lang of langs) {
        await _processLang(lang, config);
    }
}

// ---- text of the desktop shell ----

// The Electron shell (phoenix-desktop repository) draws a few texts itself: the project tab strip, its menus and
// the tab limit dialogs. Its English text is in src-electron/nls/root.json of that repository. To have it
// translated with everything else, the translation run copies it to the end of src/nls/root/strings.js, between
// the two marker comments below and with DESKTOP_ before each key. The translations stay in this repository only:
// at run time Phoenix sends its DESKTOP_ strings to the shell (see setProjectTabStrings in src/phoenix/shell.js).
//
// Nothing happens if phoenix-desktop is not checked out next to this repository (or at PHOENIX_DESKTOP_DIR): the
// strings injected by the last run that had it stay as they are.
const DESKTOP_KEY_PREFIX = 'DESKTOP_';
const DESKTOP_STRINGS_BEGIN = '// phoenix-desktop-repo auto injected translations begin';
const DESKTOP_STRINGS_END = '// phoenix-desktop-repo auto injected translations end';
// a note for who reads strings.js, injected with the strings
const DESKTOP_STRINGS_NOTE = `    // ---------------------------------------------------------------------------------------------------------
    // Text of the desktop shell (project tab strip, its menus and dialogs). DO NOT EDIT anything between the
    // begin and end markers: it is injected from src-electron/nls/root.json of the phoenix-desktop repository
    // when the translations are run (npm run translateLocal). Change a text there, not here.
`;
const ROOT_STRINGS_FILE = path.resolve(__dirname, '..', 'src', 'nls', 'root', 'strings.js');

// the nls folder of the shell, or null if the phoenix-desktop repository is not there
function _getDesktopShellNlsDir() {
    const desktopDir = process.env.PHOENIX_DESKTOP_DIR || path.resolve(__dirname, '..', '..', 'phoenix-desktop');
    const shellNlsDir = path.join(desktopDir, 'src-electron', 'nls');
    return fs.existsSync(path.join(shellNlsDir, 'root.json')) ? shellNlsDir : null;
}

/**
 * Puts the English text of the desktop shell into src/nls/root/strings.js, replacing what an earlier run put
 * there. Call before the translation.
 * @return {boolean} true if strings.js was changed
 */
function injectDesktopShellStrings() {
    const shellNlsDir = _getDesktopShellNlsDir();
    if (!shellNlsDir) {
        console.log('Desktop shell strings not injected: phoenix-desktop repository not found.');
        return false;
    }
    const shellRoot = JSON.parse(fs.readFileSync(path.join(shellNlsDir, 'root.json'), 'utf8'));
    const lines = Object.keys(shellRoot).sort().map(key =>
        `    ${JSON.stringify(DESKTOP_KEY_PREFIX + key)}: ${JSON.stringify(shellRoot[key])}`);
    const block = `    ${DESKTOP_STRINGS_BEGIN}\n${DESKTOP_STRINGS_NOTE}${lines.join(',\n')}\n` +
        `    ${DESKTOP_STRINGS_END}\n`;
    const source = fs.readFileSync(ROOT_STRINGS_FILE, 'utf8');
    const begin = source.indexOf(DESKTOP_STRINGS_BEGIN);
    const end = source.indexOf(DESKTOP_STRINGS_END);
    let updated;
    if (begin !== -1 && end > begin) {
        const blockStart = source.lastIndexOf('\n', begin) + 1;
        const blockEnd = source.indexOf('\n', end) + 1;
        updated = source.slice(0, blockStart) + block + source.slice(blockEnd);
    } else {
        // first time: at the end of the strings, after a comma on what was the last one
        const close = source.lastIndexOf('});');
        if (close === -1) {
            throw new Error(`Cannot inject the desktop shell strings: no "});" in ${ROOT_STRINGS_FILE}`);
        }
        const before = source.slice(0, close).replace(/\s*$/, '');
        // an empty line sets the block apart
        updated = `${before}${before.endsWith(',') ? '' : ','}\n\n${block}${source.slice(close)}`;
    }
    if (updated === source) {
        return false;
    }
    fs.writeFileSync(ROOT_STRINGS_FILE, updated);
    // the strings in memory are those of the file as it was
    delete require.cache[require.resolve(ROOT_STRINGS_FILE)];
    require(ROOT_STRINGS_FILE);
    rootStrings = requireDefinedStrings;
    console.log(`Desktop shell strings: ${lines.length} strings injected into src/nls/root/strings.js`);
    return true;
}

// ---- mdviewer translation ----

/**
 * Flatten a nested object into dot-notation keys.
 * { toolbar: { done: "Done" } } → { "toolbar.done": "Done" }
 */
function _flattenObject(obj, prefix = '') {
    const result = {};
    for (const key of Object.keys(obj)) {
        const fullKey = prefix ? `${prefix}.${key}` : key;
        if (typeof obj[key] === 'object' && obj[key] !== null && !Array.isArray(obj[key])) {
            Object.assign(result, _flattenObject(obj[key], fullKey));
        } else {
            result[fullKey] = obj[key];
        }
    }
    return result;
}

/**
 * Unflatten dot-notation keys back into a nested object.
 * { "toolbar.done": "Done" } → { toolbar: { done: "Done" } }
 */
function _unflattenObject(obj) {
    const result = {};
    for (const flatKey of Object.keys(obj)) {
        const parts = flatKey.split('.');
        let current = result;
        for (let i = 0; i < parts.length - 1; i++) {
            if (!current[parts[i]] || typeof current[parts[i]] !== 'object') {
                current[parts[i]] = {};
            }
            current = current[parts[i]];
        }
        current[parts[parts.length - 1]] = obj[flatKey];
    }
    return result;
}

async function translateMdviewer() {
    const mdNlsDir = 'src-mdviewer/src/md-nls-autogenerated';
    const localesDir = 'src-mdviewer/src/locales';
    const enJsonPath = path.join(localesDir, 'en.json');
    const rootStringsPath = path.join(mdNlsDir, 'root', 'strings.json');

    if (!fs.existsSync(enJsonPath)) {
        console.log("[mdviewer] en.json not found, skipping mdviewer translation.");
        return;
    }

    // Flatten en.json → root/strings.json (source of truth → NLS format)
    const enNested = _getJson(enJsonPath);
    const enFlat = getSortedObject(_flattenObject(enNested));
    if (!fs.existsSync(path.join(mdNlsDir, 'root'))) {
        fs.mkdirSync(path.join(mdNlsDir, 'root'), { recursive: true });
    }
    fs.writeFileSync(rootStringsPath, JSON.stringify(enFlat, null, 2));
    console.log(`[mdviewer] Flattened en.json → root/strings.json (${Object.keys(enFlat).length} keys)`);

    const mdRootStrings = enFlat;

    console.log("[mdviewer] Starting mdviewer locale translation...");
    let langs = _getAllNLSFolders(mdNlsDir);
    console.log("[mdviewer] Locales:", langs);

    const config = {
        nlsDir: mdNlsDir,
        sourceStrings: mdRootStrings,
        format: 'json',
        errorsFile: path.join(mdNlsDir, 'errors.txt')
    };

    for (let lang of langs) {
        await _processLang(lang, config);
    }

    // Copy translated flat JSON → nested locale files for mdviewer runtime
    console.log("[mdviewer] Copying translations to locales folder...");
    for (let lang of langs) {
        if (lang === 'root') {
            continue;
        }
        const flatStrings = _getJson(path.join(mdNlsDir, lang, 'strings.json'));
        if (!Object.keys(flatStrings).length) {
            continue;
        }
        const nested = _unflattenObject(flatStrings);
        fs.writeFileSync(
            path.join(localesDir, `${lang}.json`),
            JSON.stringify(nested, null, 2) + '\n'
        );
    }

    console.log("[mdviewer] mdviewer locale translation complete.");
}

// ---- report of what is not translated ----

// GitHub refuses an issue body over 65536 characters; this leaves room for what the workflow adds to it.
const REPORT_MAX_CHARS = 60000;
// A hidden line that lets the workflow tell its own issue from any other.
const REPORT_MARKER = '<!-- missing-translations-report -->';

/**
 * Lists the keys that need translating in the locales of one set of strings. Keys that are missing in exactly the
 * same locales are put together, as most strings are missing everywhere at once.
 *
 * @param {object} config - { nlsDir, sourceStrings, format }
 * @return {{langs: string[], keys: string[], changedKeys: string[]}[]} The group with the most locales first;
 *     empty when every locale is fully translated. `changedKeys` are the keys of the group that some locale has
 *     translated before from another English text.
 * @private
 */
function _getMissingGroups(config) {
    const langsOfKey = new Map(), changed = new Set();
    for (const lang of _getAllNLSFolders(config.nlsDir).sort()) {
        if (lang === 'root') {
            continue;
        }
        const state = _getLangState(lang, config);
        for (const key of Object.keys(state.pendingTranslate)) {
            if (!langsOfKey.has(key)) {
                langsOfKey.set(key, []);
            }
            langsOfKey.get(key).push(lang);
        }
        state.changedKeys.forEach(key => changed.add(key));
    }
    const groups = new Map();
    for (const key of Array.from(langsOfKey.keys()).sort()) {
        const langs = langsOfKey.get(key);
        const signature = langs.join(',');
        if (!groups.has(signature)) {
            groups.set(signature, { langs, keys: [], changedKeys: [] });
        }
        groups.get(signature).keys.push(key);
        if (changed.has(key)) {
            groups.get(signature).changedKeys.push(key);
        }
    }
    return Array.from(groups.values())
        .sort((a, b) => b.langs.length - a.langs.length || b.keys.length - a.keys.length);
}

function _getMdviewerConfig() {
    const enJsonPath = 'src-mdviewer/src/locales/en.json';
    if (!fs.existsSync(enJsonPath)) {
        return null;
    }
    return {
        nlsDir: 'src-mdviewer/src/md-nls-autogenerated',
        sourceStrings: getSortedObject(_flattenObject(_getJson(enJsonPath))),
        format: 'json'
    };
}

/**
 * Writes the groups of one set of strings as Markdown, cutting the key lists short once the budget is used up.
 *
 * @param {string} title - heading of the section
 * @param {string} sourceFile - the English file the keys come from
 * @param {{langs: string[], keys: string[], changedKeys: string[]}[]} groups
 * @param {{left: number}} budget - characters that may still be written, reduced by what this writes
 * @return {string} Markdown, empty when there are no groups.
 * @private
 */
function _renderMissingSection(title, sourceFile, groups, budget) {
    if (!groups.length) {
        return '';
    }
    const lines = [`## ${title}`, '', `English source: \`${sourceFile}\``, ''];
    for (const group of groups) {
        const changed = new Set(group.changedKeys);
        lines.push(`### ${group.keys.length} ${group.keys.length === 1 ? 'key' : 'keys'} in ` +
            `${group.langs.length} ${group.langs.length === 1 ? 'language' : 'languages'}`, '',
            `**Languages:** ${group.langs.map(lang => `\`${lang}\``).join(', ')}`, '', '**Keys:**', '');
        let written = 0;
        for (const key of group.keys) {
            const line = `- \`${key}\`${changed.has(key) ? ' (English text changed)' : ''}`;
            if (budget.left < line.length + 1) {
                break;
            }
            budget.left -= line.length + 1;
            lines.push(line);
            written++;
        }
        if (written < group.keys.length) {
            lines.push(`- … and ${group.keys.length - written} more, left out to keep this within the size ` +
                'GitHub allows. Run `npm run reportMissingTranslations` for the whole list.');
        }
        lines.push('');
    }
    return lines.join('\n');
}

/**
 * Finds the strings that are not translated in the Phoenix and Markdown viewer locales and writes them as a
 * Markdown report, for the issue the translation workflow keeps. Nothing is translated and no locale file changes.
 *
 * The report goes to the file named by `MISSING_TRANSLATIONS_REPORT`, by default `missing-translations.md` in the
 * system's temporary folder. When nothing is missing, no file is left there.
 *
 * @return {Promise<{missingKeys: number, languages: number, reportFile: string}>} Distinct keys and locales that
 *     are affected, over both sets of strings.
 */
async function reportMissingTranslations() {
    const reportFile = process.env.MISSING_TRANSLATIONS_REPORT || path.join(os.tmpdir(), 'missing-translations.md');
    const phoenixGroups = _getMissingGroups({ nlsDir: 'src/nls', sourceStrings: rootStrings, format: 'js' });
    const mdviewerConfig = _getMdviewerConfig();
    const mdviewerGroups = mdviewerConfig ? _getMissingGroups(mdviewerConfig) : [];

    const keys = new Set(), langs = new Set();
    for (const [prefix, groups] of [['phoenix:', phoenixGroups], ['mdviewer:', mdviewerGroups]]) {
        for (const group of groups) {
            group.keys.forEach(key => keys.add(prefix + key));
            group.langs.forEach(lang => langs.add(lang));
        }
    }
    const result = { missingKeys: keys.size, languages: langs.size, reportFile };
    if (!keys.size) {
        fs.rmSync(reportFile, { force: true });
        console.log('All strings are translated in every locale.');
        return result;
    }

    const budget = { left: REPORT_MAX_CHARS };
    const report = [
        REPORT_MARKER,
        `**${keys.size} strings need translation, in ${langs.size} languages.**`,
        'Missing translations detected. Please run translations with `npm run translateLocal`.',
        _renderMissingSection('Phoenix', 'src/nls/root/strings.js', phoenixGroups, budget),
        _renderMissingSection('Markdown viewer', 'src-mdviewer/src/locales/en.json', mdviewerGroups, budget)
    ].filter(part => part !== '').join('\n\n').replace(/\n{3,}/g, '\n\n');
    fs.mkdirSync(path.dirname(path.resolve(reportFile)), { recursive: true });
    fs.writeFileSync(reportFile, report.trimEnd() + '\n');
    console.log(report);
    console.log(`\n${keys.size} strings need translation in ${langs.size} languages. Report: ${reportFile}`);
    return result;
}

exports.translate = translate;
exports.reportMissingTranslations = reportMissingTranslations;
exports.translateMdviewer = translateMdviewer;
exports.injectDesktopShellStrings = injectDesktopShellStrings;
exports.coreAiTranslate = coreAiTranslate;
exports.shallowEqual = shallowEqual;
exports.getSortedObject = getSortedObject;
