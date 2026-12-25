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

    const QuickDocsProvider = require("languageTools/QuickDocsProvider"),
        HoverProvider       = require("languageTools/HoverProvider"),
        Strings             = require("strings");

    describe("unit:LSP Quick Docs", function () {

        describe("documentation made safe to show", function () {
            /** The HTML as elements, to ask what is in it. */
            function parsed(html) {
                return new DOMParser().parseFromString("<body>" + html + "</body>", "text/html").body;
            }

            it("keeps the text, the code and the links to the web of documentation", function () {
                const safe = parsed(HoverProvider._sanitizeHtml(
                    "<pre><code class=\"language-ts\">function total(): number</code></pre>" +
                    "<p>Adds <em>all</em> of it. See <a href=\"https://example.com/docs\">the docs</a>.</p>" +
                    "<ul><li><code>items</code> the list</li></ul>"));
                expect(safe.querySelector("pre code").textContent).toBe("function total(): number");
                expect(safe.querySelector("pre code").className).toBe("language-ts");
                expect(safe.querySelector("p").textContent).toBe("Adds all of it. See the docs.");
                expect(safe.querySelector("a").getAttribute("href")).toBe("https://example.com/docs");
                expect(safe.querySelector("li code").textContent).toBe("items");
            });

            it("takes out what runs code, and leaves the rest of the element it was in", function () {
                const safe = parsed(HoverProvider._sanitizeHtml(
                    "<p onclick=\"steal()\" class=\"note\">Text</p>" +
                    "<script>steal()</script><iframe src=\"https://example.com\"></iframe>" +
                    "<object data=\"x.swf\"></object><embed src=\"x.swf\">" +
                    "<img src=\"https://example.com/x.png\" alt=\"chart\" onerror=\"steal()\" onload=\"steal()\">" +
                    "<svg onload=\"steal()\"><script>steal()</script><text>drawn</text></svg>"));
                expect(safe.querySelectorAll("script, iframe, object, embed").length).toBe(0);
                expect(safe.querySelector("p").textContent).toBe("Text");
                expect(safe.querySelector("p").getAttribute("onclick")).toBeNull();
                expect(safe.querySelector("p").className).toBe("note");
                // the picture stays, without its handlers
                const picture = safe.querySelector("img");
                expect(picture.getAttribute("src")).toBe("https://example.com/x.png");
                expect(picture.getAttribute("alt")).toBe("chart");
                expect(picture.getAttribute("onerror")).toBeNull();
                expect(picture.getAttribute("onload")).toBeNull();
                expect(safe.querySelector("svg").getAttribute("onload")).toBeNull();
                expect(safe.querySelector("svg text").textContent).toBe("drawn");
            });

            it("takes the address off a link or a picture when the address runs code", function () {
                const safe = parsed(HoverProvider._sanitizeHtml(
                    "<a href=\"javascript:steal()\">one</a><a href=\" JavaScript:steal()\">two</a>" +
                    "<a href=\"vbscript:steal()\">three</a><a href=\"data:text/html,x\">four</a>" +
                    "<a href=\"http://example.com\">five</a><a href=\"mailto:me@example.com\">six</a>" +
                    "<a href=\"#part\">seven</a><a href=\"docs/guide.md\">eight</a>" +
                    "<img src=\"data:image/png;base64,AAAA\"><img src=\"data:image/svg+xml,<svg/>\">" +
                    "<img src=\"javascript:steal()\">"));
                const hrefs = Array.from(safe.querySelectorAll("a")).map(link => link.getAttribute("href"));
                expect(hrefs).toEqual([null, null, null, null, "http://example.com", "mailto:me@example.com",
                    "#part", "docs/guide.md"]);
                const pictures = Array.from(safe.querySelectorAll("img")).map(img => img.getAttribute("src"));
                expect(pictures).toEqual(["data:image/png;base64,AAAA", null, null]);
                expect(safe.textContent).toBe("onetwothreefourfivesixseveneight");
            });

            it("renders Markdown with HTML in it into safe HTML", function () {
                const html = HoverProvider.renderContents({
                    kind: "markdown",
                    value: "```ts\nfunction total(): number\n```\n\nAdds it up. <img src=x onerror=\"steal()\">" +
                        "<script>steal()</script>\n\n*@param* `items` the list"
                });
                const safe = parsed(html);
                expect(safe.querySelectorAll("script").length).toBe(0);
                expect(safe.querySelector("img").getAttribute("onerror")).toBeNull();
                expect(safe.querySelector("pre code").textContent.trim()).toBe("function total(): number");
                expect(safe.textContent).toContain("Adds it up.");
                expect(safe.querySelector("em").textContent).toBe("@param");
            });

            it("has nothing to show for empty documentation", function () {
                expect(HoverProvider.renderContents(null)).toBeNull();
                expect(HoverProvider.renderContents("")).toBeNull();
                expect(HoverProvider.renderContents({kind: "markdown", value: "  \n "})).toBeNull();
                expect(HoverProvider.renderContents([])).toBeNull();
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

            /** A client whose hover answers with `answer`: a hover, or a function that makes the promise. */
            function clientWith(capabilities, answer) {
                return {
                    servesDocument: () => true,
                    getServerCapabilities: () => capabilities,
                    requestHover: function (params) {
                        if (typeof answer === "function") {
                            return answer(params);
                        }
                        return new $.Deferred().resolve(answer).promise();
                    }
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
                QuickDocsProvider.init(() => clients);
            });

            afterEach(function () {
                QuickDocsProvider.init(() => []);
                QuickDocsProvider._setRequestTimeoutForTests(5000);
            });

            it("does not answer for a file that no language server serves", function () {
                expect(QuickDocsProvider._quickDocsProvider(editorAt("total"), {line: 3, ch: 5})).toBeNull();
                clients = [Object.assign(clientWith({hoverProvider: true}), {servesDocument: () => false})];
                expect(QuickDocsProvider._quickDocsProvider(editorAt("total"), {line: 3, ch: 5})).toBeNull();
            });

            it("says that the server is starting while it has not told what it can do", function () {
                clients = [clientWith(null)];
                expect(QuickDocsProvider._quickDocsProvider(editorAt("total"), {line: 3, ch: 5}))
                    .toBe(Strings.LSP_QUICK_DOCS_SERVER_STARTING);
            });

            it("does not answer for a server that has no documentation", function () {
                clients = [clientWith({definitionProvider: true})];
                expect(QuickDocsProvider._quickDocsProvider(editorAt("total"), {line: 3, ch: 5})).toBeNull();
            });

            it("does not ask the server about blank space, punctuation or several lines", function () {
                let asked = 0;
                clients = [clientWith({hoverProvider: true}, function () {
                    asked++;
                    return new $.Deferred().resolve(null).promise();
                })];
                ["", "   ", "(", "});", "=>"].forEach(function (token) {
                    expect(QuickDocsProvider._quickDocsProvider(editorAt(token), {line: 3, ch: 5})).toBeNull();
                });
                const editor = editorAt("total");
                editor.getSelection = () => ({start: {line: 3, ch: 0}, end: {line: 5, ch: 2}});
                expect(QuickDocsProvider._quickDocsProvider(editor, {line: 3, ch: 0})).toBeNull();
                expect(asked).toBe(0);
            });

            it("shows the documentation of the name at the cursor, rendered and safe", async function () {
                let askedWith = null;
                clients = [clientWith({hoverProvider: true}, function (params) {
                    askedWith = params;
                    return new $.Deferred().resolve({contents: {
                        kind: "markdown",
                        value: "```ts\nfunction total(items: number[]): number\n```\n\nAdds the items up." +
                            "<script>steal()</script>\n\n*@param* `items` the list"
                    }}).promise();
                })];
                const outcome = await outcomeOf(
                    QuickDocsProvider._quickDocsProvider(editorAt("total"), {line: 3, ch: 5}));
                expect(askedWith).toEqual({filePath: "/test/host.js", cursorPos: {line: 3, ch: 5}});
                const viewer = outcome.resolved;
                expect(viewer instanceof QuickDocsProvider._QuickDocsViewer).toBeTrue();
                const $docs = viewer.$htmlContent.find(".lsp-quick-docs-scroller");
                expect($docs.find("pre code").text().trim()).toBe("function total(items: number[]): number");
                expect($docs.text()).toContain("Adds the items up.");
                expect($docs.find("em").text()).toBe("@param");
                expect($docs.find("script").length).toBe(0);
                // there to read: nothing in it can be typed into
                expect(viewer.$htmlContent.find("textarea, input, [contenteditable]").length).toBe(0);
            });

            it("has nothing to show for a name that the server has no documentation for", async function () {
                for (const answer of [null, {contents: ""}, {contents: {kind: "markdown", value: " "}}]) {
                    clients = [clientWith({hoverProvider: true}, answer)];
                    const outcome = await outcomeOf(
                        QuickDocsProvider._quickDocsProvider(editorAt("total"), {line: 3, ch: 5}));
                    // no reason of its own: the editor then shows its usual "no Quick Docs here"
                    expect(outcome).toEqual({rejected: undefined});
                }
            });

            it("says that the server is busy when it does not answer in time", async function () {
                QuickDocsProvider._setRequestTimeoutForTests(50);
                clients = [clientWith({hoverProvider: true}, () => new $.Deferred().promise())];
                const outcome = await outcomeOf(
                    QuickDocsProvider._quickDocsProvider(editorAt("total"), {line: 3, ch: 5}));
                expect(outcome).toEqual({rejected: Strings.LSP_QUICK_DOCS_SERVER_BUSY});
            });

            it("has nothing to show, and no message of its own, when the request fails", async function () {
                clients = [clientWith({hoverProvider: true},
                    () => new $.Deferred().reject(new Error("server gone")).promise())];
                const outcome = await outcomeOf(
                    QuickDocsProvider._quickDocsProvider(editorAt("total"), {line: 3, ch: 5}));
                expect(outcome).toEqual({rejected: undefined});
            });
        });
    });
});
