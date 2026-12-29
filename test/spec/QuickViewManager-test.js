/*
 * GNU AGPL-3.0 License
 *
 * Copyright (c) 2021 - present core.ai . All rights reserved.
 * Original work Copyright (c) 2013 - 2021 Adobe Systems Incorporated. All rights reserved.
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

/*global describe, it, expect, beforeEach, awaitsFor, awaitsForDone, beforeAll, afterAll */

define(function (require, exports, module) {


    var SpecRunnerUtils    = require("spec/SpecRunnerUtils"),
        KeyEvent           = require("utils/KeyEvent");

    describe("integration:Quick View", function () {
        let testFolder = SpecRunnerUtils.getTestPath("/spec/quickview-extn-test-files");

        // load from testWindow
        var testWindow,
            brackets,
            CommandManager,
            Commands,
            EditorManager,
            QuickViewManager,
            editor,
            testFile = "test.css",
            testFileJS = "test.js",
            testFileHTML = "test.html",
            oldFile;

        beforeAll(async function () {
            testWindow = await SpecRunnerUtils.createTestWindowAndRun();

            await SpecRunnerUtils.loadProjectInTestWindow(testFolder);
        }, 30000);

        beforeEach(async function () {
            // Create a new window that will be shared by ALL tests in this spec.
            if (!testWindow) {
                testWindow = await SpecRunnerUtils.createTestWindowAndRun();

                await SpecRunnerUtils.loadProjectInTestWindow(testFolder);
            }

            // Load module instances from brackets.test
            brackets = testWindow.brackets;
            CommandManager = brackets.test.CommandManager;
            Commands = brackets.test.Commands;
            EditorManager = brackets.test.EditorManager;
            QuickViewManager = brackets.test.QuickViewManager;

            if (testFile !== oldFile) {
                await awaitsForDone(SpecRunnerUtils.openProjectFiles([testFile]), "open test file: " + testFile);

                editor  = EditorManager.getCurrentFullEditor();
                oldFile = testFile;
            }
        }, 30000);

        afterAll(async function () {
            testWindow       = null;
            brackets         = null;
            CommandManager   = null;
            Commands         = null;
            EditorManager    = null;
            QuickViewManager = null;
            await SpecRunnerUtils.closeTestWindow();
        }, 30000);

        async function getPopoverAtPos(lineNum, columnNum) {
            editor  = EditorManager.getCurrentFullEditor();
            var cm = editor._codeMirror,
                pos = { line: lineNum, ch: columnNum },
                token;

            editor.setCursorPos(pos);
            token = cm.getTokenAt(pos, true);

            return QuickViewManager._queryPreviewProviders(editor, pos, token);
        }

        async function showPopoverAtPos(line, ch) {
            var popoverInfo = await getPopoverAtPos(line, ch);
            QuickViewManager._forceShow(popoverInfo);
        }

        describe("Quick view display", function () {

            function getBounds(object, useOffset) {
                var left = (useOffset ? object.offset().left : parseInt(object.css("left"), 10)),
                    top = (useOffset ? object.offset().top : parseInt(object.css("top"), 10));
                return {
                    left: left,
                    top: top,
                    right: left + object.outerWidth(),
                    bottom: top + object.outerHeight()
                };
            }

            function boundsInsideWindow(object) {
                // For the popover, we can't use offset(), because jQuery gets confused by the
                // scale factor and transform origin that the animation uses. Instead, we rely
                // on the fact that its offset parent is body, and just test its explicit left/top
                // values.
                var bounds = getBounds(object, false),
                    editorBounds = getBounds(testWindow.$("#editor-holder"), true);
                return bounds.left   >= editorBounds.left   &&
                    bounds.right  <= editorBounds.right  &&
                    bounds.top    >= editorBounds.top    &&
                    bounds.bottom <= editorBounds.bottom;
            }

            async function toggleOption(commandID, text) {
                var promise = CommandManager.execute(commandID);
                await awaitsForDone(promise, text);
            }

            function isHidden(el) {
                return (el.offsetParent === null);
            }

            it("popover is positioned within window bounds", async function () {
                var $popover  = testWindow.$("#quick-view-container");
                expect($popover.length).toEqual(1);

                // Popover should be below item
                await showPopoverAtPos(3, 12);
                expect(boundsInsideWindow($popover)).toBeTruthy();

                // Popover should above item
                await showPopoverAtPos(20, 33);
                expect(boundsInsideWindow($popover)).toBeTruthy();

                // Turn off word wrap for next tests
                await toggleOption(Commands.TOGGLE_WORD_WRAP, "Toggle word-wrap");

                // Popover should be inside right edge
                await showPopoverAtPos(81, 36);
                expect(boundsInsideWindow($popover)).toBeTruthy();

                // Popover should be inside left edge
                var scrollX = editor._codeMirror.defaultCharWidth()  * 80,
                    scrollY = editor._codeMirror.defaultTextHeight() * 70;

                editor.setScrollPos(scrollX, scrollY);      // Scroll right
                await showPopoverAtPos(82, 136);
                expect(boundsInsideWindow($popover)).toBeTruthy();

                // restore word wrap
                await toggleOption(Commands.TOGGLE_WORD_WRAP, "Toggle word-wrap");
            });

            it("only runs a provider's visible work between showing and dismissing its preview", function () {
                const events = [];
                const preview = {
                    start: {line: 3, ch: 10},
                    end: {line: 3, ch: 12},
                    content: testWindow.document.createElement("button"),
                    onShown: () => events.push("shown"),
                    onHidden: () => events.push("hidden")
                };
                QuickViewManager.showQuickView(editor, preview);
                expect(preview.content.isConnected).toBeTrue();
                expect(events).toEqual(["shown"]);
                QuickViewManager.hideQuickView();
                QuickViewManager.hideQuickView();
                expect(preview.content.isConnected).toBeFalse();
                expect(events).toEqual(["shown", "hidden"]);
            });

            it("places a preview on the side and at the edge its provider asks for", async function () {
                const $popover = testWindow.$("#quick-view-container");
                const preview = {
                    start: {line: 20, ch: 10},
                    end: {line: 20, ch: 14},
                    content: testWindow.document.createElement("button")
                };
                // Where the preview was put. Its box on screen still grows for a moment after it shows.
                const placed = () => ({
                    left: parseFloat($popover[0].style.left),
                    top: parseFloat($popover[0].style.top)
                });
                // The line needs room above it, so that the preview is above unless it is asked to be below.
                editor.setCursorPos(20, 10);
                editor.setScrollPos(0, 0);
                await awaitsFor(() => editor.getScrollPos().y === 0 && editor.charCoords(preview.start).top > 200,
                    "the line to be in view");
                QuickViewManager.showQuickView(editor, preview);
                expect($popover.hasClass("preview-bubble-above")).toBeTrue();
                expect(placed().top).toBeLessThan(editor.charCoords(preview.start).top);
                QuickViewManager.hideQuickView();

                preview.placement = {side: "below", align: "start"};
                QuickViewManager.showQuickView(editor, preview);
                expect($popover.hasClass("preview-bubble-below")).toBeTrue();
                expect(placed().top).toBeGreaterThan(editor.charCoords(preview.start).bottom);
                expect(Math.abs(placed().left - editor.charCoords(preview.start).left)).toBeLessThan(1);

                // A provider can move its preview when it changes what the preview shows.
                preview.placement = {side: "below", align: "end"};
                preview.content.textContent = "more";
                await awaitsFor(() => Math.abs(placed().left - editor.charCoords(preview.end).left) < 1,
                    "the preview to move");
                expect($popover.hasClass("preview-bubble-below")).toBeTrue();
                QuickViewManager.hideQuickView();
            });

            it("keeps the popover on input scroll but dismisses it on editor scroll", async function () {
                await showPopoverAtPos(3, 12);
                editor._codeMirror.getInputField().dispatchEvent(new testWindow.Event("scroll"));
                expect(QuickViewManager.isQuickViewShown()).toBeTrue();
                editor.getScrollerElement().dispatchEvent(new testWindow.Event("scroll"));
                expect(QuickViewManager.isQuickViewShown()).toBeFalse();
            });

            it("keeps the popover on a scroll outside the editor that leaves its text in place", async function () {
                await showPopoverAtPos(3, 12);
                const tabBar = testWindow.document.querySelector("#editor-holder .phoenix-tab-bar");
                expect(tabBar).not.toBeNull();
                expect(tabBar.contains(editor.getRootElement())).toBeFalse();
                // The tab bar scrolls to its active tab a few frames after a file opens, and the pane gets a
                // scroll event with it.
                tabBar.dispatchEvent(new testWindow.Event("scroll"));
                expect(QuickViewManager.isQuickViewShown()).toBeTrue();
                const pane = editor.getRootElement().parentElement;
                pane.dispatchEvent(new testWindow.Event("scroll"));
                expect(QuickViewManager.isQuickViewShown()).toBeTrue();
                QuickViewManager.hideQuickView();
            });

            it("dismisses the popover on a scroll outside the editor that moves its text", async function () {
                await showPopoverAtPos(3, 12);
                const root = editor.getRootElement(), pane = root.parentElement;
                const oldMargin = root.style.marginTop;
                try {
                    // As a scroll of what the editor is in does.
                    root.style.marginTop = "20px";
                    pane.dispatchEvent(new testWindow.Event("scroll"));
                    expect(QuickViewManager.isQuickViewShown()).toBeFalse();
                } finally {
                    root.style.marginTop = oldMargin;
                }
            });

            it("popover is dismissed on escape key press", async function () {
                let $popover  = testWindow.$("#quick-view-container");
                expect($popover.length).toEqual(1);

                // Popover should be below item
                await showPopoverAtPos(3, 12);
                expect(isHidden($popover[0])).toBeFalse();

                SpecRunnerUtils.simulateKeyEvent(KeyEvent.DOM_VK_ESCAPE, "keydown", $popover[0]);
                expect(isHidden($popover[0])).toBeTrue();
            });

            it("active editor is focussed after popover dismissed", async function () {
                let $popover  = testWindow.$("#quick-view-container");
                expect($popover.length).toEqual(1);

                // Popover should be below item
                await showPopoverAtPos(3, 12);
                expect(isHidden($popover[0])).toBeFalse();
                $popover.focus();

                SpecRunnerUtils.simulateKeyEvent(KeyEvent.DOM_VK_ESCAPE, "keydown", $popover[0]);
                expect(isHidden($popover[0])).toBeTrue();
                // somehow we should try to get the actual focus element in future, but focus tests are hard to do.
                expect(EditorManager.getFocusedEditor()).toBeTruthy();
            });

            it("highlight matched text when popover shown", async function () {
                await showPopoverAtPos(4, 14);
                var markers = editor._codeMirror.findMarksAt({line: 4, ch: 14});
                let rangeMarker = null;
                for(let marker of markers){
                    if(marker.type === 'range'){
                        rangeMarker = marker;
                        break;
                    }
                }
                expect(rangeMarker).toBeDefined();
                let range = rangeMarker.find();
                // there are two quick views, if the test started before css lint, then we will only have color preview
                // at ch:11, else the css lint error preview starts at 4
                expect([4, 11].includes(range.from.ch)).toBeTrue();
                expect(range.to.ch).toBe(18);
            });

        });

        describe("Quick view register provider", function (){
            let pos, token, line;

            function getProvider(html, {noPreview, filterQuickView, name}) {
                return {
                    QUICK_VIEW_NAME: name,
                    filterQuickView,
                    getQuickView: function(editor, posx, tokenx, linex) {
                        expect(editor).toBeDefined();
                        pos = posx; token = tokenx; line = linex;
                        return new Promise((resolve, reject)=>{
                            if(noPreview){
                                reject();
                                return;
                            }
                            resolve({
                                start: {line: posx.line, ch:tokenx.start},
                                end: {line: posx.line, ch:tokenx.end},
                                content: html
                            });
                        });
                    }
                };
            }

            let provider = getProvider("<div id='blinker-fluid'>hello world</div>",
                {name: "provider"});
            let provider2 = getProvider("<div id='blinker-fluid2'>hello world</div>",
                {name: "provider2"});
            let providerNoPreview = getProvider("<div id='blinker-fluid3'>hello world</div>",
                {noPreview:true, name: "providerNoPreview"});

            beforeEach(async function () {
                await awaitsForDone(SpecRunnerUtils.openProjectFiles([testFile]), "open test file: " + testFile);
            });

            it("should register and unregister preview provider for all languages", async function () {
                QuickViewManager.registerQuickViewProvider(provider, ["all"]);
                let popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid").length).toBe(1);
                expect(line).toBe("    color: #2491F5;");
                expect(pos).toEql({ line: 4, ch: 14 });
                expect(token.string).toBe("#2491F5");

                QuickViewManager.removeQuickViewProvider(provider, ["all"]);
                popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid").length).toBe(0);
            });

            it("should register and unregister preview provider for a single language", async function () {
                // This test exercises QuickViewManager's per-language registration (register for one
                // language vs "all"). It deliberately uses HTML rather than JavaScript: on the desktop
                // build, JS/TS files also carry the LSP hover provider, whose previews would obscure
                // what this test checks. HTML is not served by the LSP, so the provider under test is
                // the only one in play and the assertions hold on both desktop and browser builds.
                QuickViewManager.registerQuickViewProvider(provider, ["html"]);

                // Open file is CSS (testFile from beforeEach); an html-only provider must not preview.
                let popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid").length).toBe(0);

                await awaitsForDone(SpecRunnerUtils.openProjectFiles([testFileHTML]), "open test file: " + testFileHTML);

                popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid").length).toBe(1);
                expect(line.length > 1).toBeTrue();
                expect(pos).toEql({ line: 4, ch: 14 });

                QuickViewManager.removeQuickViewProvider(provider, ["html"]);
                popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo).toBe(null);
            });

            it("should multiple providers all provide previews", async function () {
                QuickViewManager.registerQuickViewProvider(provider, ["all"]);
                QuickViewManager.registerQuickViewProvider(provider2, ["all"]);
                let popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid").length).toBe(1);
                expect(popoverInfo.content.find("#blinker-fluid2").length).toBe(1);

                QuickViewManager.removeQuickViewProvider(provider, ["all"]);
                popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid1").length).toBe(0);
                expect(popoverInfo.content.find("#blinker-fluid2").length).toBe(1);

                QuickViewManager.removeQuickViewProvider(provider2, ["all"]);
                popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid1").length).toBe(0);
                expect(popoverInfo.content.find("#blinker-fluid2").length).toBe(0);
            });

            it("should filterQuickView filter preview if multiple providers returned previews", async function () {
                let filterPopoverNames, filterCalled = false;
                let filteredProvider1 = getProvider("<div id='blinker-fluid4'>hello world</div>",
                    {filterQuickView: function (popovers) {
                        let popoverToReturn = popovers;
                        filterCalled = true;
                        filterPopoverNames = [];
                        for(let popover of popovers){
                            if(popover.providerInfo.provider.QUICK_VIEW_NAME === "filteredProvider1"){
                                popoverToReturn = [popover];
                            }
                            filterPopoverNames.push(popover.providerInfo.provider.QUICK_VIEW_NAME);
                        }
                        return popoverToReturn;
                    }, name: "filteredProvider1"});
                QuickViewManager.registerQuickViewProvider(provider, ["all"]);
                QuickViewManager.registerQuickViewProvider(filteredProvider1, ["all"]);
                let popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid").length).toBe(0);
                expect(popoverInfo.content.find("#blinker-fluid4").length).toBe(1);
                expect(filterPopoverNames.includes("filteredProvider1")).toBeTrue();
                expect(filterPopoverNames.includes("provider")).toBeTrue();
                expect(filterCalled).toBeTrue();

                filterCalled = false;
                QuickViewManager.removeQuickViewProvider(filteredProvider1, ["all"]);
                popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid").length).toBe(1);
                expect(filterPopoverNames.includes("filteredProvider1")).toBeTrue();
                expect(filterPopoverNames.includes("provider")).toBeTrue();
                expect(filterCalled).toBeFalse();

                QuickViewManager.removeQuickViewProvider(provider, ["all"]);
            });

            it("should multiple filterQuickView be invoked for each provider", async function () {
                let filter1Called, filter2Called;
                let filteredProvider1 = getProvider("<div id='blinker-fluid4'>hello world</div>",
                    {filterQuickView: function (popovers) {
                        filter1Called = true;
                    }, name: "filteredProvider1"});
                let filteredProvider2 = getProvider("<div id='blinker-fluid5'>hello world</div>",
                    {filterQuickView: function (popovers) {
                            filter2Called = true;
                        }, name: "filteredProvider2"});
                QuickViewManager.registerQuickViewProvider(filteredProvider1, ["all"]);
                QuickViewManager.registerQuickViewProvider(filteredProvider2, ["all"]);
                let popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid4").length).toBe(1);
                expect(popoverInfo.content.find("#blinker-fluid5").length).toBe(1);
                expect(filter1Called).toBeTrue();
                expect(filter2Called).toBeTrue();

                filter1Called = false;
                filter2Called = false;
                QuickViewManager.removeQuickViewProvider(filteredProvider1, ["all"]);
                popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid4").length).toBe(0);
                expect(popoverInfo.content.find("#blinker-fluid5").length).toBe(1);
                expect(filter1Called).toBeFalse();
                expect(filter2Called).toBeTrue();

                QuickViewManager.removeQuickViewProvider(filteredProvider2, ["all"]);
            });

            it("should multiple filterQuickView be invoked only if a provider provided some results", async function () {
                let filter1Called = false, filter2Called = false;
                let filteredProvider1 = getProvider("<div id='blinker-fluid4'>hello world</div>",
                    {filterQuickView: function (popovers) {
                        filter1Called = true;
                    }, noPreview: true, name: "filteredProvider1"});
                let filteredProvider2 = getProvider("<div id='blinker-fluid5'>hello world</div>",
                    {filterQuickView: function (popovers) {
                        filter2Called = true;
                    }, name: "filteredProvider2"});
                QuickViewManager.registerQuickViewProvider(filteredProvider1, ["all"]);
                QuickViewManager.registerQuickViewProvider(filteredProvider2, ["all"]);
                let popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid4").length).toBe(0);
                expect(popoverInfo.content.find("#blinker-fluid5").length).toBe(1);
                expect(filter1Called).toBeFalse();
                expect(filter2Called).toBeTrue();

                QuickViewManager.removeQuickViewProvider(filteredProvider2, ["all"]);
            });

            it("should show preview if some providers didnt give preview", async function () {
                QuickViewManager.registerQuickViewProvider(provider, ["all"]);
                QuickViewManager.registerQuickViewProvider(provider2, ["all"]);
                QuickViewManager.registerQuickViewProvider(providerNoPreview, ["all"]);
                let popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid").length).toBe(1);
                expect(popoverInfo.content.find("#blinker-fluid2").length).toBe(1);
                expect(popoverInfo.content.find("#blinker-fluid3").length).toBe(0);

                QuickViewManager.removeQuickViewProvider(provider, ["all"]);
                popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid1").length).toBe(0);
                expect(popoverInfo.content.find("#blinker-fluid2").length).toBe(1);
                expect(popoverInfo.content.find("#blinker-fluid3").length).toBe(0);

                QuickViewManager.removeQuickViewProvider(provider2, ["all"]);
                popoverInfo = await getPopoverAtPos(4, 14);
                expect(popoverInfo.content.find("#blinker-fluid1").length).toBe(0);
                expect(popoverInfo.content.find("#blinker-fluid2").length).toBe(0);
                expect(popoverInfo.content.find("#blinker-fluid3").length).toBe(0);
            });
        });
    });
});
