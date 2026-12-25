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

/*global describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, awaitsFor, awaitsForDone, path, jsPromise, spyOn */

define(function (require, exports, module) {

    const SpecRunnerUtils = brackets.getModule("spec/SpecRunnerUtils");

    const IMPLICIT_ANY_MESSAGE = "implicitly has an 'any' type";

    describe("integration:TypeScript LSP", function () {
        const testRootSpec = "/spec/TypeScriptSupport-test-files/";
        let testFolder = SpecRunnerUtils.getTestPath(testRootSpec),
            testWindow,
            $,
            EditorManager,
            CommandManager,
            Commands,
            CodeInspection,
            QuickViewManager;

        // The LSP runs only in the desktop app (it spawns the vtsls Node process), so these tests
        // are meaningless in the browser build - register a single skipped placeholder and bail.
        if (!Phoenix.isNativeApp) {
            it("is desktop-only - skipped in the browser build", function () {
                expect(Phoenix.isNativeApp).toBeFalsy();
            });
            return;
        }

        beforeAll(async function () {
            testWindow = await SpecRunnerUtils.createTestWindowAndRun();
            $ = testWindow.$;
            EditorManager = testWindow.brackets.test.EditorManager;
            CommandManager = testWindow.brackets.test.CommandManager;
            Commands = testWindow.brackets.test.Commands;
            CodeInspection = testWindow.brackets.test.CodeInspection;
            QuickViewManager = testWindow.brackets.getModule("features/QuickViewManager");
            CodeInspection.toggleEnabled(true);
            // createTestWindowAndRun already waited for the app (and so the extension's appReady, which
            // wires the lazy-start hooks) to finish loading. The server itself starts lazily on the
            // first served-language file - the warm-up below opens a .ts, which starts it; waiting for
            // its diagnostics ("not assignable") is the real readiness signal.

            // Warm up tsserver. Its very first request pays a large one-time cost - spawning node,
            // launching vtsls, and loading the TypeScript library + project - which on a slow/loaded
            // CI runner can exceed a single spec's timeout (fast dev machines never see it). Pay it
            // once here with a generous budget so every spec below talks to an already-primed server;
            // later project-switch restarts reuse the warm process and are fast.
            await SpecRunnerUtils.loadProjectInTestWindow(testFolder + "ts/");
            await awaitsForDone(SpecRunnerUtils.openProjectFiles(["type-error.ts"]), "warm-up: open type-error.ts");
            await awaitsFor(function () {
                return $("#problems-panel").text().includes("not assignable");
            }, "tsserver to warm up on first cold start", 90000);
        }, 100000);

        afterAll(async function () {
            testWindow = null;
            $ = null;
            EditorManager = null;
            CommandManager = null;
            Commands = null;
            CodeInspection = null;
            await SpecRunnerUtils.closeTestWindow();
        }, 30000);

        function panelText() {
            return $("#problems-panel").text();
        }

        async function _openInProject(subFolder, fileName) {
            await SpecRunnerUtils.loadProjectInTestWindow(testFolder + subFolder);
            await awaitsForDone(SpecRunnerUtils.openProjectFiles([fileName]), "open " + fileName);
        }

        it("should report TypeScript type errors from the language server", async function () {
            await _openInProject("ts/", "type-error.ts");
            // type-error.ts assigns a string to a `number` -> TS2322 "... not assignable ...".
            await awaitsFor(function () {
                return panelText().includes("not assignable");
            }, "TypeScript type error to be reported", 30000);
        }, 45000);

        it("should reject the parent call's parameter hints inside a callback body only", async function () {
            // tsserver treats the whole callback argument INCLUDING its body as "inside the call",
            // so without the body gate the parent signature popup shows (and never dismisses)
            // while coding inside the callback. The gate REJECTS the request (instead of declining
            // in hasParameterHints) so the manager dismisses the popup without falling through to
            // the legacy Tern JS provider. Object-literal arguments must keep their hints.
            const tsMain = await new Promise(function (resolve, reject) {
                const ExtensionLoader = testWindow.brackets.test.ExtensionLoader;
                const ctx = ExtensionLoader.getRequireContextForExtension("TypeScriptSupport");
                ctx(["main"], resolve, reject);
            });
            const client = tsMain._getClient();
            expect(client).toBeTruthy();
            const provider = client.parameterHints;
            await _openInProject("ts/", "type-error.ts");
            const editor = EditorManager.getActiveEditor();
            editor.document.setText(
                "function withOptions(cb: (n: number) => void, options: { color: string }) { cb(1); }\n" +
                "withOptions((n) => {\n" +
                "    console.log()\n" +
                "}, { color: \"red\" });\n"
            );

            // inside the callback BODY -> the request is rejected outright (popup suppressed /
            // auto-dismissed there), while the provider still owns the request
            editor.setCursorPos(2, 4);
            expect(provider.hasParameterHints(editor, null)).toBe(true);
            expect(provider.getParameterHints(true, false).state()).toBe("rejected");

            // inside a NESTED call's parens within the body (`console.log(|)`) -> that call's own
            // hints must flow; the just-typed "(" is the token at the cursor and must be counted
            const logLine = editor.document.getLine(2);
            editor.setCursorPos(2, logLine.indexOf("(") + 1);
            expect(provider.getParameterHints(true, false).state()).not.toBe("rejected");

            // directly inside the argument list -> hints flow to the server as usual
            editor.setCursorPos(1, 12);
            expect(provider.getParameterHints(true, false).state()).not.toBe("rejected");

            // inside an object-literal argument -> hints still flow
            const literalLine = editor.document.getLine(3);
            editor.setCursorPos(3, literalLine.indexOf("\"red\""));
            expect(provider.getParameterHints(true, false).state()).not.toBe("rejected");

            // minified-style lines (>2000 chars) are never token-scanned (that walk is quadratic
            // and can freeze the UI): the popup is suppressed there, EXCEPT directly at a call
            // head, which a cheap plain-text window decides
            const filler = "x1=1;".repeat(500); // 2500 chars
            const minified = "process.on(\"x\", () => {" + filler + "console.log(";
            editor.document.setText(minified);
            editor.setCursorPos(0, minified.length);                 // right after `console.log(`
            expect(provider.getParameterHints(true, false).state()).not.toBe("rejected");
            editor.setCursorPos(0, minified.indexOf(filler) + 1000); // deep in the filler
            expect(provider.getParameterHints(true, false).state()).toBe("rejected");

            await awaitsForDone(CommandManager.execute(Commands.FILE_CLOSE,
                { fullPath: testFolder + "ts/type-error.ts", _forceClose: true }));
        }, 45000);

        // Parse a source snippet with a "|" cursor marker into {text, pos}.
        function _parseCursorMarker(src) {
            const idx = src.indexOf("|");
            const before = src.substring(0, idx);
            const line = before.split("\n").length - 1;
            const ch = line === 0 ? idx : idx - before.lastIndexOf("\n") - 1;
            return { text: src.replace("|", ""), pos: { line: line, ch: ch } };
        }

        it("should classify cursor contexts for the parameter-hint body gate", async function () {
            // Table-driven coverage of _inFunctionBodyInsideArgs. inBody: true means the parent
            // call's signature popup is suppressed at the "|" cursor; false means hints flow.
            const CASES = [
                // function bodies nested in call arguments -> suppress
                { name: "blank arrow body", src: "on(\"x\", () => { | })", inBody: true },
                { name: "arrow body after a statement", src: "on(\"x\", () => { log(\"hi\"); | })", inBody: true },
                { name: "multi-line arrow body", src: "on(\"x\", (a, b) => {\n  const c = a + b;\n  |\n})",
                    inBody: true },
                { name: "function-expression body", src: "arr.map(function (x) { | })", inBody: true },
                { name: "if block inside a callback body", src: "f(x => { if (y) { | } })", inBody: true },
                { name: "object method shorthand body", src: "f({ m() { | } })", inBody: true },
                { name: "class method body in class-expression arg", src: "f(class { m() { | } })", inBody: true },
                { name: "statement position after a closed nested call", src: "f(() => { g(); | })", inBody: true },
                // also true with no call around it - harmless, servers offer no signature there
                { name: "top-level function body", src: "function a() { | }", inBody: true },

                // argument positions -> hints must flow
                { name: "empty argument list", src: "withOptions(|)", inBody: false },
                { name: "second argument", src: "f(a, |)", inBody: false },
                { name: "after a closed nested call, still in args", src: "f(g(1), |)", inBody: false },
                { name: "nested call inside a callback body", src: "f(() => { console.log(|) })", inBody: false },
                { name: "nested call with args inside a body", src: "f(() => { log(\"a\", |) })", inBody: false },

                // object/array literals in arguments -> hints must flow
                { name: "object literal argument", src: "css({ color: | })", inBody: false },
                { name: "nested object literal", src: "cfg({ a: { b: | } })", inBody: false },
                { name: "object literal inside an array argument", src: "f([{ a: | }])", inBody: false },
                { name: "parenthesized object literal", src: "f(({ a: | }))", inBody: false },

                // strings and comments are invisible to the scan
                { name: "brace inside a string argument", src: "f(\"some { text\", |)", inBody: false },
                { name: "brace inside a template string", src: "f(`some { brace | text`)", inBody: false },
                { name: "brace inside a block comment", src: "f(/* { */ |2)", inBody: false },
                { name: "brace inside a line comment", src: "f(1, // { comment\n  |2)", inBody: false },

                // not in any call at all
                { name: "top-level statement", src: "const x = |;", inBody: false }
            ];
            const tsMain = await new Promise(function (resolve, reject) {
                const ExtensionLoader = testWindow.brackets.test.ExtensionLoader;
                const ctx = ExtensionLoader.getRequireContextForExtension("TypeScriptSupport");
                ctx(["main"], resolve, reject);
            });
            await _openInProject("ts/", "type-error.ts");
            const editor = EditorManager.getActiveEditor();
            const failures = [];
            CASES.forEach(function (testCase) {
                const parsed = _parseCursorMarker(testCase.src);
                editor.document.setText(parsed.text);
                editor.setCursorPos(parsed.pos.line, parsed.pos.ch);
                const actual = tsMain._inFunctionBodyInsideArgs(editor);
                if (actual !== testCase.inBody) {
                    failures.push(testCase.name + ": expected inBody=" + testCase.inBody + " but got " + actual);
                }
            });
            expect(failures).toEqual([]);
            await awaitsForDone(CommandManager.execute(Commands.FILE_CLOSE,
                { fullPath: testFolder + "ts/type-error.ts", _forceClose: true }));
        }, 45000);

        it("should decide call heads on minified-style lines via the plain-text window", async function () {
            // Table-driven coverage of _atCallHeadPlainText (used only on >2000-char lines, where
            // token-scanning is too expensive). atHead: true means hints are allowed there.
            const filler = "x=1;".repeat(80); // 320 chars of paren/brace-free filler
            const CASES = [
                { name: "right after an open paren", line: "foo(", ch: 4, atHead: true },
                { name: "between autoclosed parens", line: "foo()", ch: 4, atHead: true },
                { name: "after an argument", line: "foo(a, ", ch: 7, atHead: true },
                { name: "after a closed nested call", line: "foo(bar(1), ", ch: 12, atHead: true },
                { name: "after a matched object-literal argument", line: "foo({a:1}, ", ch: 11, atHead: true },
                // conservative on minified lines: any enclosing brace suppresses
                { name: "inside a body brace", line: "f(() => {" + filler, ch: 9 + 40, atHead: false },
                { name: "inside an object-literal argument", line: "foo({ ", ch: 6, atHead: false },
                { name: "no parens within the window", line: filler + filler, ch: 300, atHead: false },
                { name: "call paren beyond the 200-char window", line: "foo(" + "a".repeat(250), ch: 254,
                    atHead: false },
                { name: "line start", line: "foo", ch: 0, atHead: false }
            ];
            const tsMain = await new Promise(function (resolve, reject) {
                const ExtensionLoader = testWindow.brackets.test.ExtensionLoader;
                const ctx = ExtensionLoader.getRequireContextForExtension("TypeScriptSupport");
                ctx(["main"], resolve, reject);
            });
            const failures = [];
            CASES.forEach(function (testCase) {
                const actual = tsMain._atCallHeadPlainText(testCase.line, testCase.ch);
                if (actual !== testCase.atHead) {
                    failures.push(testCase.name + ": expected atHead=" + testCase.atHead + " but got " + actual);
                }
            });
            expect(failures).toEqual([]);
        }, 45000);

        it("should report implicit-any in a JS project that opts into checkJs", async function () {
            // js-checkjs has a jsconfig.json with checkJs + noImplicitAny, so the untyped parameter
            // in implicit.js IS flagged - and our diagnostic filter keeps it (the project opted in).
            await _openInProject("js-checkjs/", "implicit.js");
            await awaitsFor(function () {
                return panelText().includes(IMPLICIT_ANY_MESSAGE);
            }, "implicit-any to be reported under checkJs", 30000);
        }, 45000);

        it("should NOT report implicit-any in a plain JS project", async function () {
            // Precondition: confirm the server actually produces implicit-any for this exact code
            // (under checkJs), so the plain-project assertion below reflects gating, not just timing.
            await _openInProject("js-checkjs/", "implicit.js");
            await awaitsFor(function () {
                return panelText().includes(IMPLICIT_ANY_MESSAGE);
            }, "implicit-any under checkJs (precondition)", 30000);

            // Same code in a plain JS project (no jsconfig / no @ts-check): the "go add types" nag
            // must not appear. Wait for inspection to settle clean, then assert it is absent.
            await _openInProject("js-plain/", "implicit.js");
            await awaitsFor(function () {
                return $("#status-inspection").hasClass("inspection-valid");
            }, "plain JS inspection to settle with no problems", 30000);
            expect(panelText().includes(IMPLICIT_ANY_MESSAGE)).toBe(false);
        }, 75000);

        it("defers JSHint to the language server in a plain JS project", async function () {
            // The language server is the JS linter on desktop, so the legacy JSHint linter must defer
            // to it: the file below would draw a "Missing semicolon. jshint (W033)" nag if JSHint ran,
            // but it must not appear. (No .jshintrc, so JSHint isn't explicitly opted in.)
            const FileSystem = testWindow.brackets.test.FileSystem;
            const LSPClient = await new Promise(function (resolve) {
                testWindow.brackets.getModule(["languageTools/LSPClient"], resolve);
            });
            // A plain JS project (js-plain has no jsconfig/tsconfig). Add a file JSHint would flag.
            const projectPath = await SpecRunnerUtils.getTempTestDirectory(testRootSpec + "js-plain");
            await jsPromise(SpecRunnerUtils.createTextFile(
                path.join(projectPath, "missing-semicolon.js"), 'console.log("hello")\n', FileSystem));
            await SpecRunnerUtils.loadProjectInTestWindow(projectPath);
            await awaitsForDone(SpecRunnerUtils.openProjectFiles(["missing-semicolon.js"]),
                "open missing-semicolon.js");

            // The deferral only holds while the server is the active JS linter - wait for that.
            await awaitsFor(function () {
                return LSPClient.isLintingProviderActive("javascript");
            }, "the language server to be the active JS linter", 30000);
            // The file is valid JS, so the server reports nothing; let inspection settle clean.
            await awaitsFor(function () {
                return $("#status-inspection").hasClass("inspection-valid");
            }, "inspection to settle with no problems", 30000);
            expect(panelText().toLowerCase().includes("jshint")).toBe(false);
        }, 45000);

        // ----- incremental document sync ----------------------------------------------------------

        // DocumentSync sends incremental range edits (not the whole file) when the server advertises
        // incremental sync. These two tests use the server's OWN diagnostics as the sync oracle: a
        // type error can only appear or clear exactly on cue if the server's copy of the document
        // matches the editor after every edit. If incremental replay ever drifted, the error would
        // land on the wrong text (or not at all), failing the assertion. incremental.ts is mutated in
        // memory only and force-closed without saving, so the on-disk fixture stays clean.

        function inspectionClean() {
            return $("#status-inspection").hasClass("inspection-valid");
        }

        it("keeps the server in sync across many incremental edits", async function () {
            await _openInProject("ts/", "incremental.ts");
            try {
                const editor = EditorManager.getCurrentFullEditor();
                const doc = editor.document;
                await awaitsFor(inspectionClean, "incremental.ts to start clean", 30000);

                // 1) Many single-character inserts - each a separate change record - appending a valid
                // statement. Fed only these incremental edits, the server must still parse it as clean.
                const insert = "\nlet d: number = 4;";
                for (let i = 0; i < insert.length; i++) {
                    const line = editor.lineCount() - 1;
                    doc.replaceRange(insert[i], { line: line, ch: editor.getLine(line).length });
                }
                await awaitsFor(inspectionClean, "still clean after many single-char inserts", 30000);

                // 2) A whole-line replacement (non-empty range) that introduces a type error on line 0.
                doc.replaceRange('let a: number = "oops";',
                    { line: 0, ch: 0 }, { line: 0, ch: editor.getLine(0).length });
                await awaitsFor(function () {
                    return panelText().includes("not assignable");
                }, "type error after a mid-document line replacement", 30000);

                // 3) Fix it with another replacement -> the error must clear.
                doc.replaceRange("let a: number = 0;",
                    { line: 0, ch: 0 }, { line: 0, ch: editor.getLine(0).length });
                await awaitsFor(inspectionClean, "error clears after the fix", 30000);

                // 4) A multi-line deletion (non-empty range, empty text): drop line 1 entirely. Still valid.
                doc.replaceRange("", { line: 1, ch: 0 }, { line: 2, ch: 0 });
                await awaitsFor(inspectionClean, "still clean after a deletion", 30000);
            } finally {
                // must run even on failure - a dirty file left open hangs every later
                // project switch on the save prompt, cascading into unrelated suites
                await jsPromise(CommandManager.execute(Commands.FILE_CLOSE, { _forceClose: true }))
                    .catch(function (e) { console.error("Failed closing incremental.ts", e); });
            }
        }, 90000);

        it("keeps the server in sync for a batched multi-cursor edit", async function () {
            await _openInProject("ts/", "incremental.ts");
            try {
                const editor = EditorManager.getCurrentFullEditor();
                await awaitsFor(inspectionClean, "incremental.ts to start clean", 30000);

                // Two cursors on the SAME line, edited in one operation - the order-sensitive case, since
                // the first replacement shifts the columns of the second. CodeMirror applies and reports
                // the batch so that replaying the records in array order reproduces the result; this
                // confirms our 1:1 change-record -> LSP-range map honours that ordering.
                // "let a: number = 0;" -> "let abc: number = \"hello\";"
                editor.setSelections([
                    { start: { line: 0, ch: 4 }, end: { line: 0, ch: 5 } },     // the identifier `a`
                    { start: { line: 0, ch: 16 }, end: { line: 0, ch: 17 } }    // the literal `0`
                ]);
                editor._codeMirror.replaceSelections(["abc", '"hello"']);
                // Editor side is correct by construction; the assertion that matters is the server agreeing
                // - it can only report the error if it received the same text.
                expect(editor.getLine(0)).toBe('let abc: number = "hello";');
                await awaitsFor(function () {
                    return panelText().includes("not assignable");
                }, "type error after the multi-cursor edit", 30000);

                // Revert both cursors in one operation -> the error must clear (sync holds the other way).
                editor.setSelections([
                    { start: { line: 0, ch: 4 }, end: { line: 0, ch: 7 } },     // `abc`
                    { start: { line: 0, ch: 18 }, end: { line: 0, ch: 25 } }    // `"hello"`
                ]);
                editor._codeMirror.replaceSelections(["a", "0"]);
                expect(editor.getLine(0)).toBe("let a: number = 0;");
                await awaitsFor(inspectionClean, "error clears after reverting the multi-cursor edit", 30000);
            } finally {
                // see the incremental-edits test above
                await jsPromise(CommandManager.execute(Commands.FILE_CLOSE, { _forceClose: true }))
                    .catch(function (e) { console.error("Failed closing incremental.ts", e); });
            }
        }, 90000);

        // ----- embedded JavaScript in HTML <script> tags -----------------------------------------

        // embedded.html has `var arr = [1, 2, 3];` then `arr.` inside a <script>. HTML embedded JS is
        // served by the legacy Tern provider, NOT the language server - vtsls can't semantically
        // analyze an in-memory .html doc. With vtsls running (the suite's warm-up started it), this
        // also regression-tests that the LSP stands down for documents the server doesn't sync
        // (servesDocument) instead of claiming the request and starving Tern. Asserted at the
        // provider layer rather than through SHOW_CODE_HINTS: the hint menu UI requires a FOCUSED
        // editor (CodeHintManager._startNewSession -> getFocusedEditor), which an unfocused test
        // runner window never has.
        it("provides JS completions inside an HTML <script> tag", async function () {
            await _openInProject("html/", "embedded.html");
            const editor = EditorManager.getCurrentFullEditor();
            editor.setCursorPos(6, 4); // just after `arr.`

            // Gate 1: the LSP must not claim HTML, so Tern's session gate is open.
            const LSPClient = await new Promise(function (resolve) {
                testWindow.brackets.getModule(["languageTools/LSPClient"], resolve);
            });
            expect(LSPClient.isLintingProviderActive("html")).toBe(false);

            // Gate 2 + the completion itself: Tern's registered hint provider serves the <script>.
            const ExtensionLoader = testWindow.brackets.getModule("utils/ExtensionLoader");
            const jsCodeHints = await new Promise(function (resolve, reject) {
                ExtensionLoader.getRequireContextForExtension("JavaScriptCodeHints")(["main"], resolve, reject);
            });
            let hintText = "", hintState = "not requested";
            await awaitsFor(async function () {
                if (!jsCodeHints.jsHintProvider.hasHints(editor, null)) {
                    hintState = "provider declined the editor context";
                    return false; // Tern session/worker may still be starting up
                }
                // The provider returns a Deferred for fresh hints and an object for
                // cached hints. Await either result before checking this request.
                let result;
                try {
                    hintState = "waiting for the Tern response";
                    result = await jsCodeHints.jsHintProvider.getHints(null);
                } catch (err) {
                    hintState = "request rejected: " + String(err);
                    return false; // A project/session change can cancel a pending request.
                }
                hintText = ((result && result.hints) || []).map(function (h) {
                    return $(h).text();
                }).join("|");
                hintState = "returned hints: " + hintText;
                return hintText.indexOf("push") !== -1;
            }, () => "Tern Array-member completions at arr. inside the <script>: " + hintState, 30000, 500);
            expect(hintText).toContain("push");

            await awaitsForDone(CommandManager.execute(Commands.FILE_CLOSE, { _forceClose: true }),
                "close embedded.html");
        }, 45000);

        // The docs popup beside the hint list must stay empty when its only content would be a
        // signature that just repeats the item's label (vtsls returns the label itself as `detail`
        // for keywords/plain identifiers like `this`/`throw`) - otherwise it echoes the hint row.
        it("suppresses the docs popup that would only echo the hint label", function () {
            const docHtml = testWindow.brackets.getModule("languageTools/DefaultProviders")._docPopupHtml;
            expect(docHtml({ label: "this", detail: "this" })).toBe("");
            expect(docHtml({ label: "throw", detail: "throw", documentation: "" })).toBe("");
            expect(docHtml({ label: "x" })).toBe(""); // no detail, no docs
            // A real signature or actual documentation still renders.
            expect(docHtml({ label: "foo", detail: "function foo(): void" }).length).toBeGreaterThan(0);
            expect(docHtml({ label: "this", detail: "this", documentation: "The context." }))
                .toContain("context");
        });

        // The generated ts/jsconfig carries an autoGeneratedByPhoenixCode marker whose autoManage
        // flag is the contract letting Phoenix silently rewrite/upgrade the file. Guard the contract:
        // marker present, compilerOptions preserved across rewrites, checkJs only changed when asked,
        // and tsconfig (a real build file, unlike editor-only jsconfig) always gets allowJs + noEmit.
        it("generates managed configs per the autoManage contract", async function () {
            const ExtensionLoader = testWindow.brackets.getModule("utils/ExtensionLoader");
            const CodeIntelligence = await new Promise(function (resolve, reject) {
                ExtensionLoader.getRequireContextForExtension("TypeScriptSupport")(
                    ["CodeIntelligence"], resolve, reject);
            });
            const content = CodeIntelligence._configContent;

            const js = content("jsconfig.json", null, false);
            expect(js.autoGeneratedByPhoenixCode.autoManage).toBe(true);
            expect(js.autoGeneratedByPhoenixCode.doc.length).toBeGreaterThan(0);
            expect(js.compilerOptions.checkJs).toBe(false);
            expect(js.compilerOptions.allowJs).toBeUndefined();
            expect(js.compilerOptions.noEmit).toBeUndefined();

            // The universal template: module "preserve" resolves both import and require() with no
            // extension demands (moduleResolution is implied by it, so the key must be absent);
            // react-jsx and UMD-global access reduce flavor friction.
            expect(js.compilerOptions.module).toBe("preserve");
            expect(js.compilerOptions.moduleResolution).toBeUndefined();
            expect(js.compilerOptions.jsx).toBe("react-jsx");
            expect(js.compilerOptions.allowUmdGlobalAccess).toBe(true);

            // typeAcquisition must be explicit on BOTH file types: it defaults ON for jsconfig but
            // OFF for tsconfig, so without this the jsconfig->tsconfig upgrade would silently kill
            // Node builtin/@types IntelliSense (ATA).
            expect(js.typeAcquisition).toEqual({ enable: true });

            // upgrade: existing compilerOptions survive; checkJs preserved when not passed
            const existing = { checkJs: true, target: "es2015", module: "nodenext" };
            const ts = content("tsconfig.json", existing);
            expect(ts.compilerOptions.checkJs).toBe(true);   // preserved
            expect(ts.compilerOptions.target).toBe("es2015"); // user's edit preserved
            expect(ts.compilerOptions.module).toBe("nodenext"); // user's module choice preserved
            expect(ts.compilerOptions.allowJs).toBe(true);    // build-safety additions
            expect(ts.compilerOptions.noEmit).toBe(true);
            expect(ts.typeAcquisition).toEqual({ enable: true });

            // explicit checkJs wins over the preserved value
            expect(content("jsconfig.json", { checkJs: true }, false).compilerOptions.checkJs).toBe(false);
        });

        // ----- config settings panel (friendly UI over the root ts/jsconfig) -----
        describe("config settings panel", function () {

            async function _setupConfigProject(configText, extraFiles) {
                const FileSystem = testWindow.brackets.test.FileSystem;
                const projectPath = await SpecRunnerUtils.getTempTestDirectory(testRootSpec + "js-plain", true);
                await jsPromise(SpecRunnerUtils.createTextFile(
                    path.join(projectPath, "jsconfig.json"), configText, FileSystem));
                for (const name of Object.keys(extraFiles || {})) {
                    await jsPromise(SpecRunnerUtils.createTextFile(
                        path.join(projectPath, name), extraFiles[name], FileSystem));
                }
                await SpecRunnerUtils.loadProjectInTestWindow(projectPath);
                return projectPath;
            }

            async function _generatedConfigText() {
                const ExtensionLoader = testWindow.brackets.getModule("utils/ExtensionLoader");
                const CodeIntelligence = await new Promise(function (resolve, reject) {
                    ExtensionLoader.getRequireContextForExtension("TypeScriptSupport")(
                        ["CodeIntelligence"], resolve, reject);
                });
                return JSON.stringify(CodeIntelligence._configContent("jsconfig.json", null, false), null, 4);
            }

            function _panelVisible() {
                return $("#ts-config-settings-panel").is(":visible");
            }

            afterEach(async function () {
                await awaitsForDone(CommandManager.execute(Commands.FILE_CLOSE_ALL, { _forceClose: true }),
                    "close config panel project files");
            });

            afterAll(async function () {
                await SpecRunnerUtils.removeTempDirectory();
            }, 30000);

            it("auto-shows on the root config and hides when navigating away", async function () {
                await _setupConfigProject(await _generatedConfigText(), { "app.js": "var a = 1;\n" });
                await awaitsForDone(SpecRunnerUtils.openProjectFiles(["jsconfig.json"]), "open jsconfig");
                await awaitsFor(_panelVisible, "config panel to auto-show", 30000);
                // the generated config carries the marker, so the managed-only bits are visible
                expect($("#ts-config-settings-panel .ts-cfg-auto-manage-wrap").hasClass("forced-hidden")).toBe(false);
                expect($("#ts-config-settings-panel .ts-cfg-origin").hasClass("forced-hidden")).toBe(false);

                await awaitsForDone(SpecRunnerUtils.openProjectFiles(["app.js"]), "open app.js");
                await awaitsFor(function () {
                    return !_panelVisible();
                }, "config panel to hide on navigating away", 30000);
            }, 45000);

            it("toggling Check JavaScript edits and saves the file", async function () {
                await _setupConfigProject(await _generatedConfigText(), {});
                await awaitsForDone(SpecRunnerUtils.openProjectFiles(["jsconfig.json"]), "open jsconfig");
                await awaitsFor(_panelVisible, "config panel to auto-show", 30000);

                const DocumentManager = testWindow.brackets.test.DocumentManager;
                const doc = DocumentManager.getCurrentDocument();
                expect(doc.getText().indexOf("\"checkJs\": false")).not.toBe(-1);

                const $check = $("#ts-config-settings-panel .ts-cfg-check-js");
                $check.prop("checked", true).trigger("change");
                await awaitsFor(function () {
                    return doc.getText().indexOf("\"checkJs\": true") !== -1 && !doc.isDirty;
                }, "checkJs true to be written and saved", 30000);
            }, 45000);

            it("drops to read-only for configs with comments (JSONC)", async function () {
                await _setupConfigProject(
                    "// user's commented config\n{\n    \"compilerOptions\": { \"checkJs\": true }\n}\n", {});
                await awaitsForDone(SpecRunnerUtils.openProjectFiles(["jsconfig.json"]), "open jsconfig");
                await awaitsFor(_panelVisible, "config panel to auto-show", 30000);
                await awaitsFor(function () {
                    return !$("#ts-config-settings-panel .ts-cfg-read-only").hasClass("forced-hidden");
                }, "read-only notice to show for JSONC", 30000);
                expect($("#ts-config-settings-panel .ts-cfg-controls").hasClass("forced-hidden")).toBe(true);
            }, 45000);
        });

        // ----- module flavors: the generated config must "just work" for each -----
        // Demo projects are generated per flavor with the REAL config content our generator emits
        // (also proving vtsls accepts module "preserve"), then cross-file intelligence is asserted
        // through the live server via hover (focus-independent, unlike the code-hint menu).
        // AMD/RequireJS is deliberately absent: tsserver cannot infer those modules cross-file -
        // a documented limitation, not a config problem.
        describe("module flavors served by the generated config", function () {

            async function _setupFlavorProject(files) {
                const FileSystem = testWindow.brackets.test.FileSystem;
                const ExtensionLoader = testWindow.brackets.getModule("utils/ExtensionLoader");
                const CodeIntelligence = await new Promise(function (resolve, reject) {
                    ExtensionLoader.getRequireContextForExtension("TypeScriptSupport")(
                        ["CodeIntelligence"], resolve, reject);
                });
                // randomize: a unique project path per test. Reusing a fixed temp path collides
                // with per-project persisted state - Phoenix would try to restore files an earlier
                // suite's getTempTestDirectory() wipe already deleted ("Error Opening File" dialog).
                const projectPath = await SpecRunnerUtils.getTempTestDirectory(testRootSpec + "js-plain", true);
                const cfg = CodeIntelligence._configContent("jsconfig.json", null, false);
                await jsPromise(SpecRunnerUtils.createTextFile(
                    path.join(projectPath, "jsconfig.json"), JSON.stringify(cfg, null, 4), FileSystem));
                for (const name of Object.keys(files)) {
                    await jsPromise(SpecRunnerUtils.createTextFile(
                        path.join(projectPath, name), files[name], FileSystem));
                }
                await SpecRunnerUtils.loadProjectInTestWindow(projectPath);
                await awaitsForDone(SpecRunnerUtils.openProjectFiles(["main.js"]), "open main.js");
                return EditorManager.getCurrentFullEditor();
            }

            // Hover over (line, ch) until the popover's text contains `expected` - proves the
            // symbol resolved through the server (an unresolved symbol hovers as nothing/any).
            async function _expectHoverContains(editor, line, ch, expected) {
                await awaitsFor(async function () {
                    const popover = await _hoverPopoverAt(editor, line, ch);
                    return !!(popover && popover.content && popover.content.text().indexOf(expected) !== -1);
                }, "hover at " + line + ":" + ch + " to contain '" + expected + "'", 30000, 500);
            }

            afterEach(async function () {
                await awaitsForDone(CommandManager.execute(Commands.FILE_CLOSE_ALL, { _forceClose: true }),
                    "close flavor project files");
            });

            afterAll(async function () {
                await SpecRunnerUtils.removeTempDirectory();
            }, 30000);

            it("resolves CommonJS require() across files (Node-CJS flavor)", async function () {
                const editor = await _setupFlavorProject({
                    "local.js": "module.exports = { greetCjs: function () { return \"hi\"; } };\n",
                    "main.js": "const util = require(\"./local\");\nutil.greetCjs();\n"
                });
                // hover `greetCjs` in `util.greetCjs();` - only resolvable if require() resolved
                await _expectHoverContains(editor, 1, 8, "greetCjs");
            }, 45000);

            it("resolves extensionless ESM imports (type:module flavor)", async function () {
                const editor = await _setupFlavorProject({
                    "package.json": JSON.stringify({ name: "esm-demo", type: "module" }, null, 4),
                    "lib.js": "export function greetEsm() { return \"hi\"; }\n",
                    "main.js": "import { greetEsm } from \"./lib\";\ngreetEsm();\n"
                });
                // `./lib` has no extension - nodenext-style resolution would fail here; the
                // template's module "preserve" must resolve it.
                await _expectHoverContains(editor, 1, 3, "greetEsm");
            }, 45000);

            it("gives DOM intelligence to plain browser scripts (no lib configured)", async function () {
                const editor = await _setupFlavorProject({
                    "main.js": "const el = document.querySelector(\".x\");\nel.click();\n"
                });
                // `document` types only exist because the default lib includes DOM
                await _expectHoverContains(editor, 0, 15, "Document");
            }, 45000);
        });

        // LSP quickfixes: diagnostics and fixes are separate channels - after diagnostics land, the
        // LintingProvider idle-fetches textDocument/codeAction quickfixes, decorates the cached
        // errors, and re-runs inspection so the Fix All button appears. `consol.log(1)` produces
        // TS 2552 ("Cannot find name 'consol'") whose quickfix is a single same-file text edit
        // ("Change spelling to 'console'") - exactly the admitted shape. Fix application goes
        // through Editor.replaceMultipleRanges, so no editor focus is needed (unlike the code-hint
        // menu), making this runnable in an unfocused test window.
        describe("Quick Edit through the language server", function () {
            const minifiedLine = "export function packed(){return 1}" + ";var a=1".repeat(600) + ";\n";
            const files = {
                "lib.js": [
                    "export function greet(name) {",
                    "    const text = \"hi \" + name;",
                    "    return text;",
                    "}",
                    "",
                    "export const settings = {",
                    "    color: \"red\",",
                    "    size: 2",
                    "};",
                    "",
                    "export class Shape {",
                    "    area() {",
                    "        return 1;",
                    "    }",
                    "}",
                    ""
                ].join("\n"),
                "packed.min.js": minifiedLine,
                "main.js": [
                    "import { greet, settings, Shape } from \"./lib\";",
                    "import { packed } from \"./packed.min\";",
                    "import { outside } from \"../" + "quick-edit-outside-lib\";",
                    "import { fromDep } from \"dep\";",
                    "function local(value) {",
                    "    return value + 1;",
                    "}",
                    "",
                    "greet(\"you\");",
                    "console.log(settings.color);",
                    "new Shape();",
                    "local(2);",
                    "packed();",
                    "outside();",
                    "fromDep();",
                    "/**",
                    " * Adds the tax to a price.",
                    " * @param {number} price the price before tax",
                    " * @returns {number} the price with tax",
                    " */",
                    "function withTax(price) {",
                    "    return price * 1.2;",
                    "}",
                    "withTax(5);",
                    ""
                ].join("\n")
            };
            // A dependency of the project, as npm installs one.
            const depFiles = {
                "package.json": JSON.stringify({ name: "dep", version: "1.0.0", main: "index.js", type: "module" }),
                "index.js": "export function fromDep() {\n    return \"dep\";\n}\n"
            };
            const OUTSIDE_FILE = "quick-edit-outside-lib.js";
            let projectPath, outsidePath;

            beforeAll(async function () {
                const FileSystem = testWindow.brackets.test.FileSystem;
                const ExtensionLoader = testWindow.brackets.getModule("utils/ExtensionLoader");
                const CodeIntelligence = await new Promise(function (resolve, reject) {
                    ExtensionLoader.getRequireContextForExtension("TypeScriptSupport")(
                        ["CodeIntelligence"], resolve, reject);
                });
                projectPath = await SpecRunnerUtils.getTempTestDirectory(testRootSpec + "js-plain", true);
                // A file next to the project folder, so outside of the project.
                outsidePath = path.join(path.dirname(projectPath.replace(/\/$/, "")), OUTSIDE_FILE);
                const cfg = CodeIntelligence._configContent("jsconfig.json", null, false);
                await jsPromise(SpecRunnerUtils.createTextFile(
                    path.join(projectPath, "jsconfig.json"), JSON.stringify(cfg, null, 4), FileSystem));
                for (const name of Object.keys(files)) {
                    await jsPromise(SpecRunnerUtils.createTextFile(
                        path.join(projectPath, name), files[name], FileSystem));
                }
                await jsPromise(SpecRunnerUtils.createTextFile(outsidePath,
                    "export function outside() {\n    return \"far\";\n}\n", FileSystem));
                const depFolder = path.join(projectPath, "node_modules", "dep");
                await SpecRunnerUtils.ensureExistsDirAsync(depFolder);
                for (const name of Object.keys(depFiles)) {
                    await jsPromise(SpecRunnerUtils.createTextFile(
                        path.join(depFolder, name), depFiles[name], FileSystem));
                }
                await SpecRunnerUtils.loadProjectInTestWindow(projectPath);
            }, 30000);

            beforeEach(async function () {
                await awaitsForDone(SpecRunnerUtils.openProjectFiles(["main.js"]), "open main.js");
            });

            afterEach(async function () {
                await awaitsForDone(CommandManager.execute(Commands.FILE_CLOSE_ALL, { _forceClose: true }),
                    "close the Quick Edit project files");
            });

            afterAll(async function () {
                await SpecRunnerUtils.deletePathAsync(outsidePath, true);
                await SpecRunnerUtils.removeTempDirectory();
            }, 30000);

            /**
             * Quick Edit at a place of main.js, again and again until an inline editor is there: right
             * after the project opened, the server may still be reading it.
             * @return {Promise<InlineWidget>}
             */
            async function _quickEditAt(line, ch) {
                const editor = EditorManager.getCurrentFullEditor();
                await awaitsFor(async function () {
                    if (editor.getInlineWidgets().length) {
                        return true;
                    }
                    editor.setCursorPos(line, ch);
                    await new Promise(function (resolve) {
                        CommandManager.execute(Commands.TOGGLE_QUICK_EDIT).always(resolve);
                    });
                    return editor.getInlineWidgets().length > 0;
                }, "Quick Edit to open at " + line + ":" + ch, 30000, 500);
                return editor.getInlineWidgets()[0];
            }

            /** The file and lines that the inline editor shows, one entry for each definition. */
            function _shown(widget) {
                return widget._ranges.map(function (item) {
                    return {
                        file: item.textRange.document.file.name,
                        from: item.textRange.startLine,
                        to: item.textRange.endLine
                    };
                });
            }

            /**
             * Quick Docs at a place of main.js, again and again until the docs are there: right after the
             * project opened, the server may still be reading it.
             * @return {Promise<InlineWidget>}
             */
            async function _quickDocsAt(line, ch) {
                const editor = EditorManager.getCurrentFullEditor();
                await awaitsFor(async function () {
                    if (editor.getInlineWidgets().length) {
                        return true;
                    }
                    editor.setCursorPos(line, ch);
                    await new Promise(function (resolve) {
                        CommandManager.execute(Commands.TOGGLE_QUICK_DOCS).always(resolve);
                    });
                    return editor.getInlineWidgets().length > 0;
                }, "Quick Docs to open at " + line + ":" + ch, 30000, 500);
                return editor.getInlineWidgets()[0];
            }

            it("shows the documentation of a function below the line, rendered from Markdown", async function () {
                const widget = await _quickDocsAt(23, 2);
                const $docs = widget.$htmlContent.find(".lsp-quick-docs-scroller");
                // the signature as a block of code, then what the comment says
                expect($docs.find("pre code").first().text()).toContain("function withTax(price: number): number");
                expect($docs.text()).toContain("Adds the tax to a price.");
                expect($docs.text()).toContain("the price before tax");
                expect($docs.text()).toContain("the price with tax");
                // it is there to read: there is no editor in it
                expect(widget.editor).toBeUndefined();
                expect($docs.find("textarea, input, [contenteditable]").length).toBe(0);
                // It is given the height of its text. The height it is given is read, and not the height
                // it has, which is animated and stays at nothing in a window that is not shown.
                const givenHeight = parseInt(widget.$htmlContent[0].style.height, 10);
                expect(givenHeight).toBeGreaterThan(40);
                expect(givenHeight).toBeLessThan(420);
            }, 45000);

            it("leaves the focus in the editor, where Quick Docs on the same line closes the docs again",
                async function () {
                    const editor = EditorManager.getCurrentFullEditor();
                    const widget = await _quickDocsAt(23, 2);
                    // the docs did not take the focus: the cursor is still in the code
                    expect(widget.hasFocus()).toBeFalse();
                    expect(widget.htmlContent.contains(testWindow.document.activeElement)).toBeFalse();
                    expect(editor.getFocusedInlineWidget()).toBeFalsy();
                    expect(editor.getCursorPos().line).toBe(23);

                    // Quick Docs on another line leaves these docs open, and opens those of that line
                    editor.setCursorPos(11, 2);
                    await awaitsForDone(CommandManager.execute(Commands.TOGGLE_QUICK_DOCS), "Quick Docs of local()");
                    expect(editor.getInlineWidgets().length).toBe(2);

                    // on its own line, it closes the docs of that line and no other
                    editor.setCursorPos(23, 4);
                    await awaitsForDone(CommandManager.execute(Commands.TOGGLE_QUICK_DOCS), "close the first docs");
                    expect(editor.getInlineWidgets().length).toBe(1);
                    expect(editor.getInlineWidgets()[0]).not.toBe(widget);
                    editor.setCursorPos(11, 2);
                    await awaitsForDone(CommandManager.execute(Commands.TOGGLE_QUICK_DOCS), "close the other docs");
                    expect(editor.getInlineWidgets().length).toBe(0);
                }, 60000);

            it("closes on Escape the docs of the line of the cursor, on Shift-Escape all, and brings them back",
                async function () {
                    const editor = EditorManager.getCurrentFullEditor();
                    const ESCAPE = 27;
                    // what the editor takes its keys from
                    const keyTarget = testWindow.$(editor.getRootElement()).find("textarea")[0];
                    const pressEscape = () => SpecRunnerUtils.simulateKeyEvent(ESCAPE, "keydown", keyTarget);
                    const pressShiftEscape = () => SpecRunnerUtils.simulateKeyEvent(ESCAPE, "keydown", keyTarget,
                        {shiftKey: true});
                    // Quick Docs at a place, again until one more of them is open than there was
                    const openOneMoreAt = async function (line, ch) {
                        const before = editor.getInlineWidgets().length;
                        await awaitsFor(async function () {
                            if (editor.getInlineWidgets().length > before) {
                                return true;
                            }
                            editor.setCursorPos(line, ch);
                            await new Promise(function (resolve) {
                                CommandManager.execute(Commands.TOGGLE_QUICK_DOCS).always(resolve);
                            });
                            return editor.getInlineWidgets().length > before;
                        }, "Quick Docs to open at " + line, 30000, 500);
                    };
                    const linesWithDocs = () => editor.getInlineWidgets()
                        .map(widget => editor._getInlineWidgetLineNumber(widget)).sort((a, b) => a - b);
                    const awaitDocsAt = (lines) => awaitsFor(
                        () => JSON.stringify(linesWithDocs()) === JSON.stringify(lines),
                        "docs at the lines " + lines, 20000);

                    await openOneMoreAt(23, 2);
                    await openOneMoreAt(11, 2);
                    await openOneMoreAt(8, 2);
                    expect(linesWithDocs()).toEqual([8, 11, 23]);

                    // Escape on a line that has docs closes those, and leaves the others open
                    editor.setCursorPos(11, 2);
                    pressEscape();
                    expect(linesWithDocs()).toEqual([8, 23]);

                    // Escape again with the cursor not moved brings them back, the cursor stays
                    pressEscape();
                    await awaitDocsAt([8, 11, 23]);
                    await awaitsFor(() => editor.getCursorPos().line === 11 && editor.getCursorPos().ch === 2,
                        "the cursor to be back where it was");
                    expect(editor.getFocusedInlineWidget()).toBeFalsy();

                    // once the cursor has moved, also back to the same place, they stay closed
                    pressEscape();
                    expect(linesWithDocs()).toEqual([8, 23]);
                    editor.setCursorPos(12, 0);
                    editor.setCursorPos(11, 2);
                    expect(editor._canReopenInlineWidgetsOnEscape(false)).toBeFalse();
                    pressEscape();
                    expect(linesWithDocs()).toEqual([8, 23]);

                    // on a line with no docs Escape closes nothing
                    editor.setCursorPos(12, 0);
                    pressEscape();
                    expect(linesWithDocs()).toEqual([8, 23]);
                    expect(editor.canConsumeShiftEscapeKeyEvent()).toBeFalse();

                    // Shift-Escape on a line that has docs closes all of them, and again brings all back
                    // the key goes to the editor that has the focus
                    editor.focus();
                    await awaitsFor(() => !!EditorManager.getFocusedEditor(), "the editor to have the focus");
                    editor.setCursorPos(8, 2);
                    pressShiftEscape();
                    expect(linesWithDocs()).toEqual([]);
                    // Escape does not bring back what Shift-Escape closed
                    pressEscape();
                    expect(editor._canReopenInlineWidgetsOnEscape(true)).toBeTrue();
                    pressShiftEscape();
                    await awaitDocsAt([8, 23]);
                    await awaitsFor(() => editor.getCursorPos().line === 8 && editor.getCursorPos().ch === 2,
                        "the cursor to be back where it was");

                    // Shift with a click on the close button of one closes all too, and Shift-Escape
                    // brings them back
                    const shiftClick = testWindow.$.Event("click", {shiftKey: true});
                    testWindow.$(editor.getInlineWidgets()[0].htmlContent).find(".close").trigger(shiftClick);
                    expect(linesWithDocs()).toEqual([]);
                    editor.focus();
                    pressShiftEscape();
                    await awaitDocsAt([8, 23]);

                    // and a click alone closes the one
                    testWindow.$(editor.getInlineWidgets()[0].htmlContent).find(".close").click();
                    await awaitsFor(() => editor.getInlineWidgets().length === 1, "one of the two to close");

                    editor.setCursorPos(editor._getInlineWidgetLineNumber(editor.getInlineWidgets()[0]), 2);
                    pressShiftEscape();
                    expect(linesWithDocs()).toEqual([]);
                }, 90000);

            it("shows the signature of a name that has no comment", async function () {
                const widget = await _quickDocsAt(11, 2);
                const $docs = widget.$htmlContent.find(".lsp-quick-docs-scroller");
                expect($docs.find("pre code").first().text()).toContain("function local(value: any): any");
            }, 45000);

            it("has no Quick Docs for a place with no name", async function () {
                const editor = EditorManager.getCurrentFullEditor();
                const first = await _quickDocsAt(23, 2);
                await awaitsForDone(EditorManager.closeInlineWidget(editor, first), "close the docs");
                const messages = [];
                spyOn(editor, "displayErrorMessageAtCursor").and.callFake(function (message) {
                    messages.push(message);
                });
                // the blank line 7
                editor.setCursorPos(7, 0);
                await new Promise(function (resolve) {
                    CommandManager.execute(Commands.TOGGLE_QUICK_DOCS).always(resolve);
                });
                expect(editor.getInlineWidgets().length).toBe(0);
                expect(messages).toEqual([testWindow.Strings.ERROR_QUICK_DOCS_PROVIDER_NOT_FOUND]);
            }, 60000);

            it("opens the whole function that is defined in another file", async function () {
                const widget = await _quickEditAt(8, 2);
                expect(_shown(widget)).toEqual([{file: "lib.js", from: 0, to: 3}]);
                expect(widget.editor.document.getRange({line: 0, ch: 0}, {line: 0, ch: 21}))
                    .toBe("export function greet");
            }, 45000);

            it("opens what is not a function too: a constant and a class", async function () {
                let widget = await _quickEditAt(9, 14);
                expect(_shown(widget)).toEqual([{file: "lib.js", from: 5, to: 8}]);
                await awaitsForDone(EditorManager.closeInlineWidget(EditorManager.getCurrentFullEditor(), widget),
                    "close the first inline editor");
                widget = await _quickEditAt(10, 6);
                expect(_shown(widget)).toEqual([{file: "lib.js", from: 10, to: 14}]);
            }, 60000);

            it("opens a function of the same file that is defined elsewhere in it", async function () {
                const widget = await _quickEditAt(11, 2);
                expect(_shown(widget)).toEqual([{file: "main.js", from: 4, to: 6}]);
            }, 45000);

            it("opens a definition outside the project, and lets it be edited", async function () {
                const widget = await _quickEditAt(13, 3);
                expect(_shown(widget)).toEqual([{file: OUTSIDE_FILE, from: 0, to: 2}]);
                const inlineDoc = widget.editor.document;
                expect(inlineDoc.file.fullPath.startsWith(projectPath)).toBeFalse();
                expect(widget.isReadOnly()).toBeFalse();
                expect(widget.$header.find(".inline-editor-read-only").length).toBe(0);
                inlineDoc.replaceRange("near", {line: 1, ch: 12}, {line: 1, ch: 15});
                expect(inlineDoc.getLine(1)).toBe("    return \"near\";");
            }, 45000);

            it("opens a definition in node_modules read only, and says so", async function () {
                const widget = await _quickEditAt(14, 3);
                expect(_shown(widget)).toEqual([{file: "index.js", from: 0, to: 2}]);
                expect(widget.editor.document.file.fullPath).toContain("/node_modules/dep/");
                expect(widget.isReadOnly()).toBeTrue();
                expect(widget.$header.find(".inline-editor-read-only").text())
                    .toBe(testWindow.Strings.INLINE_EDITOR_READ_ONLY);
                // the file name is still the way to the file in a full editor
                expect(widget.$header.find(".filename").attr("title")).toContain("/node_modules/dep/index.js");
            }, 45000);

            it("does not open a definition that is in a minified file, and says why", async function () {
                const editor = EditorManager.getCurrentFullEditor();
                // The server is up once another Quick Edit of this file works.
                const first = await _quickEditAt(8, 2);
                await awaitsForDone(EditorManager.closeInlineWidget(editor, first), "close the inline editor");
                const messages = [];
                spyOn(editor, "displayErrorMessageAtCursor").and.callFake(function (message) {
                    messages.push(message);
                });
                editor.setCursorPos(12, 2);
                await new Promise(function (resolve) {
                    CommandManager.execute(Commands.TOGGLE_QUICK_EDIT).always(resolve);
                });
                expect(editor.getInlineWidgets().length).toBe(0);
                expect(messages.length).toBe(1);
                expect(messages[0]).toContain("packed.min.js");
            }, 60000);

            it("leaves the place alone when the cursor is in the definition itself", async function () {
                const editor = EditorManager.getCurrentFullEditor();
                const first = await _quickEditAt(8, 2);
                await awaitsForDone(EditorManager.closeInlineWidget(editor, first), "close the inline editor");
                const messages = [];
                spyOn(editor, "displayErrorMessageAtCursor").and.callFake(function (message) {
                    messages.push(message);
                });
                // on the name of local() where it is declared
                editor.setCursorPos(4, 11);
                await new Promise(function (resolve) {
                    CommandManager.execute(Commands.TOGGLE_QUICK_EDIT).always(resolve);
                });
                expect(editor.getInlineWidgets().length).toBe(0);
                expect(messages).toEqual([testWindow.Strings.ERROR_QUICK_EDIT_PROVIDER_NOT_FOUND]);
            }, 60000);
        });

        it("wires LSP quickfixes into the problems panel Fix All workflow", async function () {
            const FileSystem = testWindow.brackets.test.FileSystem;
            const projectPath = await SpecRunnerUtils.getTempTestDirectory(testRootSpec + "ts");
            await jsPromise(SpecRunnerUtils.createTextFile(
                path.join(projectPath, "fixable.ts"), "consol.log(1);\n", FileSystem));
            await SpecRunnerUtils.loadProjectInTestWindow(projectPath);
            await awaitsForDone(SpecRunnerUtils.openProjectFiles(["fixable.ts"]), "open fixable.ts");
            try {
                await awaitsFor(function () {
                    return $("#problems-panel").text().indexOf("Cannot find name 'consol'") !== -1;
                }, "the spelling diagnostic to appear in the problems panel", 30000);

                // The idle codeAction fetch (~800ms after diagnostics settle) attaches the fix and
                // nudges a re-run - the Fix All button becoming visible proves the whole chain.
                await awaitsFor(function () {
                    const $btn = $("#problems-panel .problems-fix-all-btn");
                    return $btn.length && !$btn.hasClass("forced-hidden");
                }, "the Fix All button to appear once quickfixes are fetched", 30000);

                const editor = EditorManager.getCurrentFullEditor();
                $("#problems-panel .problems-fix-all-btn").click();
                await awaitsFor(function () {
                    return editor.document.getText().indexOf("console.log(1);") !== -1;
                }, "the quickfix to change consol -> console", 10000);
            } finally {
                // see the incremental-edits test above
                await jsPromise(CommandManager.execute(Commands.FILE_CLOSE, { _forceClose: true }))
                    .catch(function (e) { console.error("Failed closing fixable.ts", e); });
                await SpecRunnerUtils.removeTempDirectory();
            }
        }, 90000);

        // ----- hover quick-actions (Go to Definition / Find Usages) -------------------------------

        // Query the hover popover at a position the same way QuickViewManager does internally.
        async function _hoverPopoverAt(editor, line, ch) {
            const pos = { line: line, ch: ch };
            const token = editor._codeMirror.getTokenAt(pos, true);
            return QuickViewManager._queryPreviewProviders(editor, pos, token);
        }

        // sample.ts/sample.js: greetUser is declared on line 1 and called on lines 5 and 6. Each
        // lives in its own project folder so the (identically named) symbols don't collide in the
        // server's inferred project.
        const DECL_LINE = 1, CALL_LINE = 5, CALL_CH = 4;

        [{ ext: "ts", folder: "hover-ts/", file: "sample.ts" },
            { ext: "js", folder: "hover-js/", file: "sample.js" }].forEach(function (tc) {

            it("hover shows quick actions and Go to Definition navigates (" + tc.ext + ")", async function () {
                await _openInProject(tc.folder, tc.file);
                const editor = EditorManager.getCurrentFullEditor();
                let popover = null;
                await awaitsFor(async function () {
                    popover = await _hoverPopoverAt(editor, CALL_LINE, CALL_CH);
                    return !!(popover && popover.content && popover.content.find(".lsp-hover-action").length === 2);
                }, "hover quick actions to appear", 30000);

                const labels = popover.content.find(".lsp-hover-action-label").map(function () {
                    return $(this).text();
                }).get();
                expect(labels).toEqual(["Go to Definition", "Find Usages"]);

                // Click "Go to Definition" to jump from the call (line 5) to the declaration (line 1).
                // Re-click through the hover until it takes effect - the server may still be indexing
                // right after the project (re)opened, so an early click can be a no-op.
                await awaitsFor(async function () {
                    if (EditorManager.getCurrentFullEditor().getCursorPos().line === DECL_LINE) {
                        return true;
                    }
                    const pop = await _hoverPopoverAt(editor, CALL_LINE, CALL_CH);
                    const $act = pop && pop.content && pop.content.find(".lsp-hover-action").eq(0);
                    if ($act && $act.length) {
                        $act.trigger("click");
                    }
                    return EditorManager.getCurrentFullEditor().getCursorPos().line === DECL_LINE;
                }, "Go to Definition to navigate to the declaration", 30000);
                expect(EditorManager.getCurrentFullEditor().getCursorPos().line).toBe(DECL_LINE);
            }, 75000);

            it("hover Find Usages opens the references panel (" + tc.ext + ")", async function () {
                await _openInProject(tc.folder, tc.file);
                const editor = EditorManager.getCurrentFullEditor();
                await awaitsFor(async function () {
                    return !!(await _hoverPopoverAt(editor, CALL_LINE, CALL_CH));
                }, "hover popover to be available", 30000);

                // "Find Usages" is the right-aligned action; clicking it opens the references panel.
                // Retry through the hover until the panel opens (the server may still be indexing).
                await awaitsFor(async function () {
                    if ($("#reference-in-files-results").is(":visible")) {
                        return true;
                    }
                    const pop = await _hoverPopoverAt(editor, CALL_LINE, CALL_CH);
                    const $end = pop && pop.content && pop.content.find(".lsp-hover-action--end");
                    if ($end && $end.length) {
                        $end.trigger("click");
                    }
                    return $("#reference-in-files-results").is(":visible");
                }, "references panel to open", 30000);
                expect($("#reference-in-files-results").is(":visible")).toBe(true);
            }, 75000);
        });

        // ----- codeIntelligence.* server gates + showParameterHints -----
        describe("preference gates", function () {
            let PreferencesManager, LSPClient;

            beforeAll(function () {
                PreferencesManager = testWindow.brackets.test.PreferencesManager;
                LSPClient = testWindow.require("languageTools/LSPClient");
            });

            afterEach(function () {
                // restore defaults even when a spec failed mid-way
                PreferencesManager.set("codeIntelligence.typescript", true);
                PreferencesManager.set("showParameterHints", true);
            });

            it("should gate registerLanguageServer on codeIntelligence.<serverId> and auto-define the pref",
                async function () {
                    PreferencesManager.set("codeIntelligence.fakeGateSpec", false);
                    const client = await LSPClient.registerLanguageServer({
                        serverId: "fakeGateSpec",
                        command: "no-such-lsp-binary",
                        languages: ["javascript"]
                    });
                    expect(client).toBe(null);
                    // gated before any spawn attempt, but the pref is still auto-defined so
                    // plugin-supplied servers get a discoverable off-switch with a description
                    const pref = PreferencesManager.getPreference("codeIntelligence.fakeGateSpec");
                    expect(pref).toBeTruthy();
                    expect(pref.description).toContain("fakeGateSpec");
                    PreferencesManager.set("codeIntelligence.fakeGateSpec", undefined);
                });

            it("should stop the running server on pref off, block resurrection, and restart on pref on",
                async function () {
                    await _openInProject("ts/", "type-error.ts");
                    await awaitsFor(function () {
                        return LSPClient.isLintingProviderActive("typescript");
                    }, "typescript server to be active", 30000);

                    PreferencesManager.set("codeIntelligence.typescript", false);
                    await awaitsFor(function () {
                        return !LSPClient.isLintingProviderActive("typescript");
                    }, "typescript server to stop on pref off", 15000);

                    // neither restart path may resurrect a pref-disabled server
                    await LSPClient.restartLanguageServer("typescript");
                    await LSPClient.changeWorkspaceRoot("typescript");
                    expect(LSPClient.isLintingProviderActive("typescript")).toBe(false);

                    PreferencesManager.set("codeIntelligence.typescript", true);
                    await awaitsFor(function () {
                        return LSPClient.isLintingProviderActive("typescript");
                    }, "typescript server to restart on pref on", 45000);
                }, 90000);

            it("should gate the parameter hint popup on showParameterHints", async function () {
                await _openInProject("ts/", "type-error.ts");
                const editor = EditorManager.getActiveEditor();
                editor.document.setText("function add(a: number, b: number) { return a + b; }\nadd(1, 2);\n");
                editor.setCursorPos(1, 4); // inside add(|
                CommandManager.execute("showParameterHint");
                await awaitsFor(function () {
                    return $("#function-hint-container-new").is(":visible");
                }, "parameter hint popup to show", 30000);

                // flipping the pref off dismisses the visible popup
                PreferencesManager.set("showParameterHints", false);
                await awaitsFor(function () {
                    return !$("#function-hint-container-new").is(":visible");
                }, "popup to dismiss on pref off", 5000);

                // while off the gate is synchronous - no request is even issued, so the popup
                // must still be hidden right after an explicit invocation
                CommandManager.execute("showParameterHint");
                expect($("#function-hint-container-new").is(":visible")).toBe(false);

                PreferencesManager.set("showParameterHints", true);
                CommandManager.execute("showParameterHint");
                await awaitsFor(function () {
                    return $("#function-hint-container-new").is(":visible");
                }, "parameter hint popup to show again", 30000);
            }, 90000);
        });

        // ----- hint-severity diagnostics: untagged suggestions dropped, tagged ones styled -----
        describe("hint diagnostics and tags", function () {
            let publishedByFile;
            let origSetInspectionResults;

            beforeAll(function () {
                // Capture what actually reaches the linting layer (post the LSPClient hint filter)
                // so the specs can await/assert on publishes deterministically instead of relying
                // only on problems-panel text.
                const DefaultProviders = testWindow.require("languageTools/DefaultProviders");
                const proto = DefaultProviders.LintingProvider.prototype;
                publishedByFile = {};
                origSetInspectionResults = proto.setInspectionResults;
                proto.setInspectionResults = function (msgObj) {
                    const name = msgObj.uri.substring(msgObj.uri.lastIndexOf("/") + 1);
                    publishedByFile[name] = publishedByFile[name] || [];
                    publishedByFile[name].push(msgObj.diagnostics || []);
                    return origSetInspectionResults.call(this, msgObj);
                };
            });

            afterAll(function () {
                const DefaultProviders = testWindow.require("languageTools/DefaultProviders");
                DefaultProviders.LintingProvider.prototype.setInspectionResults = origSetInspectionResults;
            });

            beforeEach(async function () {
                // Isolate from whatever earlier specs left behind (dirty documents, an open
                // parameter-hint popup, stale panel state).
                await awaitsForDone(CommandManager.execute(Commands.FILE_CLOSE_ALL, { _forceClose: true }),
                    "close all files");
            });

            it("should keep tagged hints (unused/deprecated) in the panel and style the text", async function () {
                await _openInProject("ts/", "type-error.ts");
                const editor = EditorManager.getActiveEditor();
                editor.document.setText(
                    "const unusedVar: number = 1;\n" +
                    "/** @deprecated use newFn */\n" +
                    "function oldFn(): number { return 1; }\n" +
                    "oldFn();\n" +
                    "export {};\n"
                );
                // tagged hints (unused tag 1, deprecated tag 2) must survive the hint filter
                await awaitsFor(function () {
                    const all = (publishedByFile["type-error.ts"] || []).flat();
                    return all.some(function (d) { return d.tags && d.tags.indexOf(1) !== -1; }) &&
                        all.some(function (d) { return d.tags && d.tags.indexOf(2) !== -1; });
                }, "tagged unused + deprecated diagnostics to be published", 30000);
                await awaitsFor(function () {
                    return panelText().includes("never read") && panelText().includes("deprecated");
                }, "unused + deprecated hint rows in the problems panel", 30000);
                // the marked text carries the tag styles on top of the info squiggle.
                // Read the marks off the editor rather than looking for their spans in
                // the page: CodeMirror only renders spans for lines it has painted, and
                // late in a full run it had not, so this timed out with the marks - and
                // the panel rows the waits above had already seen - all in place.
                await awaitsFor(function () {
                    const classes = editor.findMarks({line: 0, ch: 0}, {line: editor.lineCount(), ch: 0})
                        .map(function (mark) { return mark.className || ""; })
                        .join(" ");
                    return classes.includes("editor-text-fragment-unnecessary") &&
                        classes.includes("editor-text-fragment-deprecated");
                }, "faded + strikethrough text marks in the editor", 30000);
            }, 90000);

            it("should drop untagged hint suggestions like the CommonJS to ESM nag", async function () {
                await _openInProject("js-plain/", "implicit.js");
                const editor = EditorManager.getActiveEditor();
                const publishesBeforeEdit = (publishedByFile["implicit.js"] || []).length;
                // "require(" is concatenated so RequireJS's static dependency scan of this module's
                // source doesn't read the string literal as an AMD dependency named "http" - that
                // fails the whole file's load and silently unregisters every suite in it.
                const requireCall = "require";
                editor.document.setText("const http = " + requireCall + "('http');\nconsole.log(http);\n");
                // the server re-publishes (possibly empty) diagnostics after the edit - wait for
                // one, then assert the untagged 80001 CommonJS suggestion never came through
                await awaitsFor(function () {
                    return (publishedByFile["implicit.js"] || []).length > publishesBeforeEdit;
                }, "a diagnostics publish for implicit.js after the edit", 30000);
                const all = (publishedByFile["implicit.js"] || []).flat();
                expect(all.some(function (d) { return d.message.indexOf("CommonJS") !== -1; })).toBe(false);
                expect(all.some(function (d) {
                    return d.severity === 4 && !(d.tags && d.tags.length);
                })).toBe(false);
                expect(panelText().includes("CommonJS")).toBe(false);
            }, 90000);
        });

        describe("usage metrics", function () {
            // Metrics go through the audit map even in the test environment (senders are
            // disabled, the audit log is not), so assertions read getLoggedDataForAudit().
            let Metrics;

            beforeAll(function () {
                Metrics = testWindow.brackets.getModule("utils/Metrics");
            });

            beforeEach(async function () {
                // Earlier suites leave dirty unsaved documents behind; a project switch with
                // those open would block on the save prompt and time the spec out.
                await awaitsForDone(CommandManager.execute(Commands.FILE_CLOSE_ALL, { _forceClose: true }),
                    "close all files");
            });

            it("should count server starts and time completion round trips per server", async function () {
                const audit = Metrics.getLoggedDataForAudit();
                // the warm-up already started the typescript server at least once
                const startEntry = audit.get("lsp.srv.Start.typescript");
                expect(startEntry && startEntry.sum >= 1).toBe(true);

                await _openInProject("ts/", "type-error.ts");
                const editor = EditorManager.getActiveEditor();
                editor.document.setText("const arr = [1, 2, 3];\narr.");
                editor.setCursorPos(1, 4); // after `arr.`

                const TsMain = await new Promise(function (resolve, reject) {
                    testWindow.brackets.getModule("utils/ExtensionLoader")
                        .getRequireContextForExtension("TypeScriptSupport")(["main"], resolve, reject);
                });
                const client = TsMain._getClient();
                expect(client).toBeTruthy();

                // Drive the LSP hint provider directly (the popup UI wants OS focus). A
                // successful completion round trip must record batched latency under
                // lsp.time.typescriptComp - visible in the audit only after a flush.
                let gotHints = false;
                await awaitsFor(function () {
                    if (gotHints) {
                        return true;
                    }
                    client.codeHints.getHints(null).done(function (result) {
                        if (result && result.hints && result.hints.length) {
                            gotHints = true;
                        }
                    });
                    return false;
                }, "completions at arr. from the typescript server", 30000, 500);

                await Metrics.flushMetrics();
                const timeEntry = audit.get("lsp.time.Comp.typescript");
                expect(timeEntry && timeEntry.count >= 1).toBe(true);
                expect(timeEntry.eventType).toBe("val");

                await awaitsForDone(CommandManager.execute(Commands.FILE_CLOSE, { _forceClose: true }),
                    "close type-error.ts");
            }, 60000);

            it("should count an LSP hint acceptance (and auto-imports) on insertHint", async function () {
                await _openInProject("ts/", "type-error.ts");
                const editor = EditorManager.getActiveEditor();
                editor.document.setText("const arr = [1, 2, 3];\narr.pu");
                editor.setCursorPos(1, 6); // after `arr.pu`

                const TsMain = await new Promise(function (resolve, reject) {
                    testWindow.brackets.getModule("utils/ExtensionLoader")
                        .getRequireContextForExtension("TypeScriptSupport")(["main"], resolve, reject);
                });
                const client = TsMain._getClient();
                let $pushHint = null;
                await awaitsFor(function () {
                    if ($pushHint) {
                        return true;
                    }
                    client._completionCache = null; // always request fresh
                    client.codeHints.getHints(null).done(function (result) {
                        const hints = (result && result.hints) || [];
                        $pushHint = hints.find(function ($hint) {
                            const token = $hint.data("token");
                            return token && token.label === "push";
                        }) || null;
                    });
                    return false;
                }, "a push completion at arr.pu", 30000, 500);

                const audit = Metrics.getLoggedDataForAudit();
                const before = audit.get("lsp.hint.Acc.typescript");
                const beforeSum = (before && before.sum) || 0;
                client.codeHints.insertHint($pushHint); // what selecting the hint with Enter does
                const after = audit.get("lsp.hint.Acc.typescript");
                expect(after && after.sum).toBeGreaterThan(beforeSum);
                expect(editor.document.getLine(1)).toContain("push");

                await awaitsForDone(CommandManager.execute(Commands.FILE_CLOSE, { _forceClose: true }),
                    "close type-error.ts");
            }, 60000);

            it("should report an error only once per key via logger.reportErrorOnce", function () {
                const logger = testWindow.logger;
                // In the test environment Bugsnag is disabled, so reportError degrades to
                // console.error - spy on that to observe the dedup.
                const spy = spyOn(testWindow.console, "error");
                const key = "unitTest.reportOnce." + Date.now();
                logger.reportErrorOnce(key, new Error("boom"), "first");
                logger.reportErrorOnce(key, new Error("boom"), "second");
                expect(spy.calls.count()).toBe(1);
                logger.reportErrorOnce(key + ".other", new Error("boom"), "third");
                expect(spy.calls.count()).toBe(2);
            });

            it("should scrub user paths from report messages but keep internal/system paths", function () {
                const scrub = testWindow.logger._scrubPathsInText;
                // home prefix cut + user project path redacted
                expect(scrub("failed on /home/alice/projects/clientX/app.js"))
                    .toBe("failed on <path>");
                expect(scrub("failed on C:\\Users\\alice\\Documents\\secret\\app.js"))
                    .toBe("failed on <path>");
                // app-managed dirs under home stay after the username is cut
                expect(scrub("server at /home/alice/.local/share/phcode/lsp/intelephense.js"))
                    .toBe("server at ~/.local/share/phcode/lsp/intelephense.js");
                // machine-generic system paths and app origins stay verbatim
                expect(scrub("spawn /usr/bin/node failed")).toBe("spawn /usr/bin/node failed");
                expect(scrub("at phtauri://localhost/assets/main.js:1:1"))
                    .toBe("at phtauri://localhost/assets/main.js:1:1");
                // non-path text untouched
                expect(scrub("code=1 signal=none")).toBe("code=1 signal=none");
                // must never throw, whatever it is fed - fails closed to a redacted placeholder
                expect(scrub(null)).toBe("null");
                expect(scrub(undefined)).toBe("undefined");
                expect(scrub(42)).toBe("42");
                expect(scrub({ toString: function () { throw new Error("boom"); } }))
                    .toBe("<scrub-failed>");
            });
        });
    });
});
