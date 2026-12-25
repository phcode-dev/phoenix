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

/*global describe, it, expect, beforeEach, afterEach, awaitsFor */

define(function (require, exports, module) {

    const QuickEditProvider = require("languageTools/QuickEditProvider"),
        Strings             = require("strings");

    describe("unit:LSP Quick Edit", function () {

        const range = (startLine, startCh, endLine, endCh) => ({
            start: {line: startLine, character: startCh},
            end: {line: endLine, character: endCh}
        });

        /** A document of the given lines, as far as the provider reads one. */
        function docOf(lines) {
            return {
                getText: () => lines.join("\n"),
                getLine: line => lines[line]
            };
        }

        describe("files that are shown read only", function () {
            it("shows a file of a dependency or of version control read only", function () {
                expect(QuickEditProvider.isReadOnlyPath("/tauri/home/me/app/node_modules/dep/index.js")).toBeTrue();
                expect(QuickEditProvider.isReadOnlyPath(
                    "/tauri/home/me/app/node_modules/typescript/lib/lib.dom.d.ts")).toBeTrue();
                expect(QuickEditProvider.isReadOnlyPath("/tauri/home/me/app/bower_components/x/x.js")).toBeTrue();
                expect(QuickEditProvider.isReadOnlyPath("/tauri/home/me/app/.git/hooks/pre-commit")).toBeTrue();
            });

            it("leaves the files of the project and of other folders editable", function () {
                expect(QuickEditProvider.isReadOnlyPath("/tauri/home/me/app/src/main.js")).toBeFalse();
                expect(QuickEditProvider.isReadOnlyPath("/tauri/home/me/other/lib.js")).toBeFalse();
                // a type declaration of the project, and a folder named vendor
                expect(QuickEditProvider.isReadOnlyPath("/tauri/home/me/app/types/app.d.ts")).toBeFalse();
                expect(QuickEditProvider.isReadOnlyPath("/tauri/home/me/app/vendor/lib.php")).toBeFalse();
                // a file that only has such a name
                expect(QuickEditProvider.isReadOnlyPath("/tauri/home/me/app/src/node_modules")).toBeFalse();
                expect(QuickEditProvider.isReadOnlyPath("/tauri/home/me/app/my_node_modules_notes/a.js"))
                    .toBeFalse();
            });
        });

        describe("the extent of a definition from the outline of its file", function () {
            const outline = [{
                name: "Shape", range: range(0, 0, 20, 1), selectionRange: range(0, 6, 0, 11),
                children: [
                    {name: "area", range: range(2, 4, 6, 5), selectionRange: range(2, 4, 2, 8)},
                    {name: "name", range: range(8, 4, 8, 20), selectionRange: range(8, 4, 8, 8)}
                ]
            }, {
                name: "helper", range: range(22, 0, 30, 1), selectionRange: range(22, 9, 22, 15)
            }];

            it("gives the whole symbol whose name is at the position", function () {
                expect(QuickEditProvider._symbolRangeAt(outline, {line: 2, character: 5})).toEqual(range(2, 4, 6, 5));
                expect(QuickEditProvider._symbolRangeAt(outline, {line: 0, character: 8})).toEqual(range(0, 0, 20, 1));
                expect(QuickEditProvider._symbolRangeAt(outline, {line: 22, character: 10}))
                    .toEqual(range(22, 0, 30, 1));
            });

            it("gives the innermost symbol around a position that is in no name", function () {
                // inside the body of area()
                expect(QuickEditProvider._symbolRangeAt(outline, {line: 4, character: 0})).toEqual(range(2, 4, 6, 5));
                // in Shape, between its members
                expect(QuickEditProvider._symbolRangeAt(outline, {line: 12, character: 0}))
                    .toEqual(range(0, 0, 20, 1));
            });

            it("reads a flat list of SymbolInformation too", function () {
                const flat = [
                    {name: "Shape", location: {uri: "file:///a.ts", range: range(0, 0, 20, 1)}},
                    {name: "area", location: {uri: "file:///a.ts", range: range(2, 4, 6, 5)}}
                ];
                expect(QuickEditProvider._symbolRangeAt(flat, {line: 3, character: 0})).toEqual(range(2, 4, 6, 5));
            });

            it("gives nothing for a position outside every symbol, or for no outline", function () {
                expect(QuickEditProvider._symbolRangeAt(outline, {line: 21, character: 0})).toBeNull();
                expect(QuickEditProvider._symbolRangeAt(null, {line: 0, character: 0})).toBeNull();
                expect(QuickEditProvider._symbolRangeAt([], {line: 0, character: 0})).toBeNull();
            });
        });

        describe("the extent of a definition in a file with no outline", function () {
            it("ends a block in braces at the line that closes it", function () {
                const doc = docOf(["function total(items) {", "    let sum = 0;", "", "    return sum;", "}",
                    "", "function other() {", "}"]);
                expect(QuickEditProvider._guessEndLine(doc, 0)).toBe(4);
            });

            it("ends a block by indentation at its last line", function () {
                const doc = docOf(["def total(items):", "    total = 0", "", "    return total", "",
                    "def other():", "    pass"]);
                expect(QuickEditProvider._guessEndLine(doc, 0)).toBe(3);
            });

            it("keeps to the one line of a definition that has no block", function () {
                const doc = docOf(["const limit = 10;", "const other = 20;"]);
                expect(QuickEditProvider._guessEndLine(doc, 0)).toBe(0);
            });

            it("ends a nested block at its own close, not at that of the block around it", function () {
                const doc = docOf(["class Shape {", "    area() {", "        return 1;", "    }", "",
                    "    name() {", "        return 2;", "    }", "}"]);
                expect(QuickEditProvider._guessEndLine(doc, 1)).toBe(3);
            });

            it("shows a bounded part of a block that never ends", function () {
                const doc = docOf(["function long() {"].concat(new Array(1000).fill("    step();")));
                expect(QuickEditProvider._guessEndLine(doc, 0)).toBe(200);
            });
        });

        describe("the provider", function () {
            let clients;

            /** An editor with the cursor in `word`, as far as the provider reads one. */
            function editorAt(word) {
                const pos = {line: 3, ch: 5};
                return {
                    document: {file: {fullPath: "/test/host.js"}},
                    getSelection: () => ({start: pos, end: pos}),
                    getToken: () => ({string: word})
                };
            }

            function clientWith(capabilities, requestDefinitionExtents) {
                return {
                    servesDocument: () => true,
                    getServerCapabilities: () => capabilities,
                    requestDefinitionExtents: requestDefinitionExtents || (() => Promise.resolve([]))
                };
            }

            /** What a promise of the provider ended with: {resolved} or {rejected: reason}. */
            async function outcomeOf(promise) {
                let outcome = null;
                promise.done(widget => { outcome = {resolved: widget}; })
                    .fail(reason => { outcome = {rejected: reason}; });
                await awaitsFor(() => outcome !== null, "the provider to answer");
                return outcome;
            }

            beforeEach(function () {
                clients = [];
                QuickEditProvider.init(() => clients);
            });

            afterEach(function () {
                QuickEditProvider.init(() => []);
                QuickEditProvider._setRequestTimeoutForTests(5000);
            });

            it("does not answer for a file that no language server serves", function () {
                expect(QuickEditProvider._quickEditProvider(editorAt("total"), {line: 3, ch: 5})).toBeNull();
                clients = [Object.assign(clientWith({definitionProvider: true}), {servesDocument: () => false})];
                expect(QuickEditProvider._quickEditProvider(editorAt("total"), {line: 3, ch: 5})).toBeNull();
            });

            it("says that the server is starting while it has not told what it can do", function () {
                clients = [clientWith(null)];
                expect(QuickEditProvider._quickEditProvider(editorAt("total"), {line: 3, ch: 5}))
                    .toBe(Strings.LSP_QUICK_EDIT_SERVER_STARTING);
            });

            it("does not answer for a server that has no definitions", function () {
                clients = [clientWith({hoverProvider: true})];
                expect(QuickEditProvider._quickEditProvider(editorAt("total"), {line: 3, ch: 5})).toBeNull();
            });

            it("does not ask the server about blank space or punctuation", function () {
                let asked = 0;
                clients = [clientWith({definitionProvider: true}, function () {
                    asked++;
                    return Promise.resolve([]);
                })];
                ["", "   ", "(", "});", "=>"].forEach(function (token) {
                    expect(QuickEditProvider._quickEditProvider(editorAt(token), {line: 3, ch: 5})).toBeNull();
                });
                expect(asked).toBe(0);
            });

            it("asks about the name at the cursor, and has nothing to show for a name with no definition",
                async function () {
                    let askedWith = null;
                    clients = [clientWith({definitionProvider: true}, function (params) {
                        askedWith = params;
                        return Promise.resolve([]);
                    })];
                    const outcome = await outcomeOf(
                        QuickEditProvider._quickEditProvider(editorAt("total"), {line: 3, ch: 5}));
                    expect(askedWith).toEqual({filePath: "/test/host.js", cursorPos: {line: 3, ch: 5}});
                    // no reason of its own: the editor then shows its usual "no Quick Edit here"
                    expect(outcome).toEqual({rejected: undefined});
                });

            it("says that the server is busy when it does not answer in time", async function () {
                QuickEditProvider._setRequestTimeoutForTests(50);
                clients = [clientWith({definitionProvider: true}, () => new Promise(function () {
                    // never answers
                }))];
                const outcome = await outcomeOf(
                    QuickEditProvider._quickEditProvider(editorAt("total"), {line: 3, ch: 5}));
                expect(outcome).toEqual({rejected: Strings.LSP_QUICK_EDIT_SERVER_BUSY});
            });

            it("has nothing to show, and no message of its own, when the request fails", async function () {
                clients = [clientWith({definitionProvider: true}, () => Promise.reject(new Error("server gone")))];
                const outcome = await outcomeOf(
                    QuickEditProvider._quickEditProvider(editorAt("total"), {line: 3, ch: 5}));
                expect(outcome).toEqual({rejected: undefined});
            });

            it("leaves a selection over several lines alone", function () {
                clients = [clientWith({definitionProvider: true})];
                const editor = editorAt("total");
                editor.getSelection = () => ({start: {line: 3, ch: 0}, end: {line: 5, ch: 2}});
                expect(QuickEditProvider._quickEditProvider(editor, {line: 3, ch: 0})).toBeNull();
            });
        });
    });
});
