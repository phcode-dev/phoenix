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

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const THIRDPARTY_DIR = path.join(ROOT, "src", "thirdparty");
const HARPER_DIR = path.join(THIRDPARTY_DIR, "harper");
const CSPELL_DIR = path.join(THIRDPARTY_DIR, "cspell");
const DICTIONARY_DIR = path.join(CSPELL_DIR, "dictionaries");
const FRANC_DIR = path.join(THIRDPARTY_DIR, "franc");
const LICENCE_DIR = path.join(THIRDPARTY_DIR, "licences");

const DICTIONARY_PACKAGE_PREFIX = "@cspell/dict-";
const BUILD_TARGETS = ["chrome100", "firefox100", "safari15"];

// Options of a CSpell dictionary definition that change lookups or suggestions.
const DICTIONARY_OPTION_KEYS = ["repMap", "dictionaryInformation", "ignoreForbiddenWords", "noSuggest",
    "caseSensitive", "useCompounds"];

// cspell-dictionary only uses node:url to print the file paths of failed loads.
const NODE_URL_SHIM = {
    name: "node-url-shim",
    setup(build) {
        build.onResolve({ filter: new RegExp("^node:url$") }, () => ({
            path: "node:url",
            namespace: "node-url-shim"
        }));
        build.onLoad({ filter: new RegExp(".*"), namespace: "node-url-shim" }, () => ({
            contents: "export function fileURLToPath(url) {\n    return String(url);\n}\n",
            loader: "js"
        }));
    }
};

function _packageDir(name) {
    return path.join(ROOT, "node_modules", name);
}

function _packageJson(name) {
    return JSON.parse(fs.readFileSync(path.join(_packageDir(name), "package.json"), "utf8"));
}

function _cleanDir(dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
}

/**
 * Parse JSON that may carry comments and trailing commas, which several
 * CSpell dictionary packages use in their cspell-ext.json.
 * @param {string} text
 * @returns {Object}
 */
function _parseJsonWithComments(text) {
    let out = "";
    let index = 0;
    let inString = false;
    while (index < text.length) {
        const char = text[index];
        const next = text[index + 1];
        if (inString) {
            out += char;
            if (char === "\\") {
                out += next;
                index += 2;
                continue;
            }
            if (char === "\"") {
                inString = false;
            }
            index++;
        } else if (char === "\"") {
            inString = true;
            out += char;
            index++;
        } else if (char === "/" && next === "/") {
            while (index < text.length && text[index] !== "\n") {
                index++;
            }
        } else if (char === "/" && next === "*") {
            index = text.indexOf("*/", index + 2) + 2;
        } else {
            out += char;
            index++;
        }
    }
    return JSON.parse(out.replace(new RegExp(",(\\s*[}\\]])", "g"), "$1"));
}

/**
 * Bundle one library into a single ES module that the spell and grammar worker can import.
 * @param {string} entrySource source of the entry module
 * @param {string} outFile
 * @param {string} banner
 * @param {Object} [extraOptions]
 * @returns {Promise<void>}
 */
async function _bundle(entrySource, outFile, banner, extraOptions) {
    console.log(`Bundling ${path.relative(ROOT, outFile)}`);
    await esbuild.build(Object.assign({
        stdin: {
            contents: entrySource,
            resolveDir: ROOT,
            loader: "js"
        },
        outfile: outFile,
        bundle: true,
        format: "esm",
        platform: "browser",
        target: BUILD_TARGETS,
        minify: true,
        legalComments: "none",
        banner: { js: banner },
        logLevel: "warning"
    }, extraOptions));
}

async function _buildHarper() {
    _cleanDir(HARPER_DIR);
    const version = _packageJson("harper.js").version;
    await _bundle("export { LocalLinter, createBinaryModuleFromUrl, Dialect } from \"harper.js\";\n",
        path.join(HARPER_DIR, "harper.mjs"),
        `/* harper.js ${version} | Apache-2.0 | https://github.com/automattic/harper */`, {
            // Only reached under Node for file:// binaries, never in the worker.
            external: ["fs"]
        });
    // Not named harper_wasm_bg.wasm on purpose: with that name harper.js also
    // tries to download the slim binary sitting next to it.
    fs.copyFileSync(path.join(_packageDir("harper.js"), "dist", "harper_wasm_bg.wasm"),
        path.join(HARPER_DIR, "harper.wasm"));
}

async function _buildCSpell() {
    _cleanDir(CSPELL_DIR);
    const cspellVersion = _packageJson("cspell-dictionary").version;
    const fflateVersion = _packageJson("fflate").version;
    await _bundle([
        "export { createSpellingDictionary, createSpellingDictionaryFromTrieFile, createCollection }",
        "    from \"cspell-dictionary\";",
        "export { gunzipSync } from \"fflate\";",
        ""
    ].join("\n"), path.join(CSPELL_DIR, "cspell.mjs"),
    `/* cspell-dictionary + cspell-trie-lib ${cspellVersion} | MIT | ` +
        `https://github.com/streetsidesoftware/cspell -- fflate ${fflateVersion} | MIT */`, {
        plugins: [NODE_URL_SHIM]
    });
}

async function _buildFranc() {
    _cleanDir(FRANC_DIR);
    const version = _packageJson("franc").version;
    await _bundle("export { franc, francAll } from \"franc\";\n", path.join(FRANC_DIR, "franc.mjs"),
        `/* franc ${version} | MIT | https://github.com/wooorm/franc */`);
}

/**
 * Every @cspell/dict-* package Phoenix depends on. Adding a dictionary is just adding its package.
 * @returns {string[]}
 */
function _dictionaryPackages() {
    const dependencies = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).dependencies;
    return Object.keys(dependencies).filter((name) => name.startsWith(DICTIONARY_PACKAGE_PREFIX)).sort();
}

/**
 * Copy every dictionary of the dictionary packages gzip compressed, and list them in manifest.json.
 * Which dictionaries are used for which file is up to the code that loads them.
 */
function _buildDictionaries() {
    _cleanDir(DICTIONARY_DIR);
    const dictionaries = {};
    for (const packageName of _dictionaryPackages()) {
        const license = _packageJson(packageName).license;
        if (license !== "MIT") {
            throw new Error(`${packageName} is ${license}, only MIT dictionaries are shipped`);
        }
        const ext = _parseJsonWithComments(fs.readFileSync(path.join(_packageDir(packageName), "cspell-ext.json"),
            "utf8"));
        for (const definition of ext.dictionaryDefinitions || []) {
            const relative = definition.path || definition.file;
            if (!relative) {
                continue;
            }
            let content = fs.readFileSync(path.join(_packageDir(packageName), relative));
            let sourceName = path.basename(relative);
            if (sourceName.endsWith(".gz")) {
                content = zlib.gunzipSync(content);
                sourceName = sourceName.slice(0, -3);
            }
            const format = sourceName.endsWith(".trie") ? "trie" : "txt";
            const file = `${definition.name}.${format}.gz`;
            fs.writeFileSync(path.join(DICTIONARY_DIR, file), zlib.gzipSync(content, { level: 9 }));
            const options = {};
            for (const key of DICTIONARY_OPTION_KEYS) {
                if (definition[key] !== undefined) {
                    options[key] = definition[key];
                }
            }
            dictionaries[definition.name] = { file, format, options };
        }
    }
    const sorted = {};
    for (const name of Object.keys(dictionaries).sort()) {
        sorted[name] = dictionaries[name];
    }
    fs.writeFileSync(path.join(DICTIONARY_DIR, "manifest.json"),
        JSON.stringify({ dictionaries: sorted }, null, 4) + "\n");
    console.log(`Copied ${Object.keys(sorted).length} CSpell dictionaries`);
}

function _readLicence(packageName) {
    const dir = _packageDir(packageName);
    const file = fs.readdirSync(dir).find((entry) => entry.toUpperCase().startsWith("LICENSE") ||
        entry.toUpperCase().startsWith("LICENCE"));
    if (!file) {
        throw new Error(`No licence file found in ${packageName}`);
    }
    return fs.readFileSync(path.join(dir, file), "utf8").trim();
}

/**
 * Write the licences of all dictionary packages as one file. Most packages share one
 * licence text, so each text is written once, under the packages that use it.
 */
function _writeDictionaryLicences() {
    const packagesByLicence = new Map();
    for (const packageName of _dictionaryPackages()) {
        const text = _readLicence(packageName);
        if (!packagesByLicence.has(text)) {
            packagesByLicence.set(text, []);
        }
        packagesByLicence.get(text).push(`${packageName}@${_packageJson(packageName).version}`);
    }
    const sections = [];
    for (const [text, packages] of packagesByLicence) {
        sections.push(packages.map((name) => `- ${name}`).join("\n") + "\n\n" + text);
    }
    fs.mkdirSync(LICENCE_DIR, { recursive: true });
    fs.writeFileSync(path.join(LICENCE_DIR, "cspell-dictionaries.markdown"),
        "# CSpell dictionaries\n\n" + sections.join("\n\n---\n\n") + "\n");
}

/**
 * Bundle Harper, CSpell and franc for the browser into src/thirdparty, along with the CSpell
 * dictionaries. Unlike the other libraries, these npm packages are made for Node or for bundlers,
 * so they cannot be copied as they are.
 * @returns {Promise<void>}
 */
async function copySpellGrammarLibs() {
    await _buildHarper();
    await _buildCSpell();
    await _buildFranc();
    _buildDictionaries();
    _writeDictionaryLicences();
}

exports.copySpellGrammarLibs = copySpellGrammarLibs;
