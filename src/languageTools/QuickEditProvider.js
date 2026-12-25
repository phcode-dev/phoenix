/*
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

/**
 * Quick Edit for every language that a language server serves. The server says where the name at the
 * cursor is defined and how far that definition goes, and the definition opens in an inline editor
 * below the line. It works for whatever the server can resolve: functions, classes, variables, types.
 *
 * There is one provider for all servers. It answers after the providers that are made for one language
 * (CSS rules of an HTML tag, colors, the Tern based JS Quick Edit of the browser app), which know
 * more about their files than a server does.
 */
define(function (require, exports, module) {

    const EditorManager          = require("editor/EditorManager"),
        DocumentManager          = require("document/DocumentManager"),
        MultiRangeInlineEditor   = require("editor/MultiRangeInlineEditor").MultiRangeInlineEditor,
        LanguageManager          = require("language/LanguageManager"),
        FileUtils                = require("file/FileUtils"),
        PathConverters           = require("languageTools/PathConverters"),
        Strings                  = require("strings"),
        StringUtils              = require("utils/StringUtils");

    // Below the providers that are registered with the default priority of 0.
    const PROVIDER_PRIORITY = -10;
    // A name can have several definitions: overloads, a declaration merged from several places.
    const MAX_TARGETS = 10;
    // A server that has started may still be reading the project, and answers late until it has.
    let requestTimeoutMs = 5000;
    // How much of a file to show when the server gave the place of the name alone, and the file has no
    // outline to find the end of the definition in.
    const MAX_GUESSED_LINES = 200;
    // Folders whose files are other people's code, or the records of a tool. A definition in one of them
    // is shown read only, so that a key pressed by accident does not change a dependency. Its file name
    // in the inline editor opens it in a full editor, where it can be edited.
    const READ_ONLY_FOLDERS = ["node_modules", "bower_components", ".git", ".hg", ".svn"];

    let _getClients = null;
    let _isRegistered = false;

    /**
     * Whether Quick Edit shows a file read only at first.
     * @param {string} fullPath
     * @return {boolean}
     */
    function isReadOnlyPath(fullPath) {
        const folders = fullPath.split("/").slice(0, -1);
        return folders.some(folder => READ_ONLY_FOLDERS.includes(folder));
    }

    function _contains(range, line, character) {
        if (line < range.start.line || line > range.end.line) {
            return false;
        }
        if (line === range.start.line && character < range.start.character) {
            return false;
        }
        return !(line === range.end.line && character > range.end.character);
    }

    /**
     * The innermost symbol of a file outline that has a position in its name, or failing that in
     * its body. Takes both forms of an outline: the tree of DocumentSymbol and the flat list of
     * SymbolInformation.
     * @param {Array<Object>} symbols
     * @param {{line: number, character: number}} position
     * @return {?{start: Object, end: Object}} the range of the whole symbol
     * @private
     */
    function _symbolRangeAt(symbols, position) {
        let byName = null, byBody = null;
        (function visit(list) {
            (list || []).forEach(function (symbol) {
                const range = symbol.range || (symbol.location && symbol.location.range);
                if (!range || !_contains(range, position.line, position.character)) {
                    return;
                }
                const nameRange = symbol.selectionRange;
                if (nameRange && _contains(nameRange, position.line, position.character)) {
                    byName = range;
                } else if (!byBody || (range.end.line - range.start.line) <=
                        (byBody.end.line - byBody.start.line)) {
                    byBody = range;
                }
                visit(symbol.children);
            });
        }(symbols));
        return byName || byBody;
    }

    /**
     * Where a definition ends, for a file with no outline: the lines below the name that are indented
     * further than it, and the line that closes them. Good for blocks in braces and for blocks by
     * indentation alike.
     * @param {Document} doc
     * @param {number} startLine
     * @return {number} the last line of the definition
     * @private
     */
    function _guessEndLine(doc, startLine) {
        const indentOf = text => text.length - text.trimStart().length;
        const lastLine = Math.min(doc.getText().split("\n").length - 1, startLine + MAX_GUESSED_LINES);
        const baseIndent = indentOf(doc.getLine(startLine) || "");
        let end = startLine;
        for (let line = startLine + 1; line <= lastLine; line++) {
            const text = doc.getLine(line) || "";
            if (!text.trim()) {
                continue;
            }
            if (indentOf(text) > baseIndent) {
                end = line;
                continue;
            }
            // the line that closes the block: "}", "});", "end" ...
            if (indentOf(text) === baseIndent && /^[\s})\]]*[;,]?\s*$|^\s*end\b/.test(text) && end > startLine) {
                end = line;
            }
            break;
        }
        return end;
    }

    function _withTimeout(promise, ms) {
        return new Promise(function (resolve, reject) {
            const timer = setTimeout(function () {
                reject(new Error("timeout"));
            }, ms);
            promise.then(function (value) {
                clearTimeout(timer);
                resolve(value);
            }, function (err) {
                clearTimeout(timer);
                reject(err);
            });
        });
    }

    function _getDocument(fullPath) {
        return new Promise(function (resolve, reject) {
            DocumentManager.getDocumentForPath(fullPath).done(resolve).fail(reject);
        });
    }

    /**
     * Turn what the server said into the ranges of an inline editor.
     * @param {LanguageClient} client
     * @param {Editor} hostEditor
     * @param {{line: number, ch: number}} pos
     * @param {string} name the word at the cursor
     * @param {Array<{uri: string, nameRange: Object, fullRange: ?Object}>} targets
     * @return {Promise<{ranges: Array, refused: ?string}>} `refused` says why there is nothing to
     *      show, when every definition is in a file that Quick Edit does not open
     * @private
     */
    async function _toRanges(client, hostEditor, pos, name, targets) {
        const hostPath = hostEditor.document.file.fullPath;
        const ranges = [];
        const seen = new Set();
        let refused = null;
        for (const target of targets) {
            if (ranges.length >= MAX_TARGETS) {
                break;
            }
            const fullPath = PathConverters.uriToPath(target.uri);
            const fileName = FileUtils.getBaseName(fullPath);
            if (LanguageManager.getLanguageForPath(fullPath).isBinary()) {
                refused = refused || StringUtils.format(Strings.LSP_QUICK_EDIT_BINARY_FILE, fileName);
                continue;
            }
            // Minified code: an inline editor on a line of it would show a wall of text that nobody
            // edits by hand. The name can say so before the file is read.
            if (FileUtils.looksMinified(null, fullPath)) {
                refused = refused || StringUtils.format(Strings.LSP_QUICK_EDIT_MINIFIED_FILE, fileName);
                continue;
            }
            let doc;
            try {
                doc = await _getDocument(fullPath);
            } catch (err) {
                // gone from disk, or too large to open
                continue;
            }
            if (FileUtils.looksMinified(doc.getText(), fullPath)) {
                refused = refused || StringUtils.format(Strings.LSP_QUICK_EDIT_MINIFIED_FILE, fileName);
                continue;
            }
            let fullRange = target.fullRange;
            if (!fullRange) {
                const symbols = await client.requestDocumentSymbols(fullPath).catch(() => null);
                fullRange = _symbolRangeAt(symbols, target.nameRange.start);
            }
            const lineStart = fullRange ? fullRange.start.line : target.nameRange.start.line;
            const lineEnd = fullRange ? fullRange.end.line : _guessEndLine(doc, lineStart);
            // The definition the cursor is in already: there is nothing to bring up from elsewhere.
            if (fullPath === hostPath && pos.line >= lineStart && pos.line <= lineEnd) {
                continue;
            }
            const key = fullPath + ":" + lineStart;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            ranges.push({
                name: name,
                document: doc,
                lineStart: lineStart,
                lineEnd: lineEnd,
                // a file that cannot be written is read only by itself
                readOnly: isReadOnlyPath(fullPath) || !doc.editable
            });
        }
        // The inline editor wants the ranges of one file next to each other.
        ranges.sort(function (a, b) {
            return FileUtils.comparePaths(a.document.file.fullPath, b.document.file.fullPath) ||
                a.lineStart - b.lineStart;
        });
        return { ranges: ranges, refused: ranges.length ? null : refused };
    }

    function _clientFor(editor) {
        const clients = _getClients ? _getClients() : [];
        return clients.find(client => client.servesDocument(editor)) || null;
    }

    /**
     * The inline edit provider. See EditorManager.registerInlineEditProvider for what it may return.
     * @param {Editor} hostEditor
     * @param {{line: number, ch: number}} pos
     * @return {?($.Promise|string)}
     */
    function quickEditProvider(hostEditor, pos) {
        const client = _clientFor(hostEditor);
        if (!client) {
            return null;
        }
        const capabilities = client.getServerCapabilities();
        if (!capabilities) {
            // registered, and not through its start yet
            return Strings.LSP_QUICK_EDIT_SERVER_STARTING;
        }
        if (!capabilities.definitionProvider) {
            return null;
        }
        const sel = hostEditor.getSelection();
        if (sel.start.line !== sel.end.line) {
            return null;
        }
        const token = hostEditor.getToken(sel.start);
        const name = token && token.string ? token.string.trim() : "";
        if (!name || !/[\p{L}\p{N}_$]/u.test(name)) {
            // blank space or punctuation: no name to look up
            return null;
        }

        const result = new $.Deferred();
        const request = client.requestDefinitionExtents({
            filePath: hostEditor.document.file.fullPath,
            cursorPos: sel.start
        });
        _withTimeout(request, requestTimeoutMs).then(function (targets) {
            return _toRanges(client, hostEditor, sel.start, name, targets);
        }).then(function (found) {
            if (!found.ranges.length) {
                // with a reason, the reason is shown; with none, the usual "no Quick Edit here"
                result.reject(found.refused || undefined);
                return;
            }
            const inlineEditor = new MultiRangeInlineEditor(found.ranges);
            inlineEditor.load(hostEditor);
            result.resolve(inlineEditor);
        }).catch(function (err) {
            result.reject(err && err.message === "timeout" ? Strings.LSP_QUICK_EDIT_SERVER_BUSY : undefined);
        });
        return result.promise();
    }

    /**
     * Register the provider. Called by LSPClient, once.
     * @param {function(): Array<LanguageClient>} getClients the language clients there are now
     */
    function init(getClients) {
        _getClients = getClients;
        if (!_isRegistered) {
            _isRegistered = true;
            EditorManager.registerInlineEditProvider(quickEditProvider, PROVIDER_PRIORITY);
        }
    }

    exports.init = init;
    exports.isReadOnlyPath = isReadOnlyPath;
    // for unit tests
    exports._symbolRangeAt = _symbolRangeAt;
    exports._guessEndLine = _guessEndLine;
    exports._quickEditProvider = quickEditProvider;
    exports._setRequestTimeoutForTests = function (ms) {
        requestTimeoutMs = ms;
    };
});
