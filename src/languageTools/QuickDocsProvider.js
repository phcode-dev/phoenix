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
 * Quick Docs for every language that a language server serves. The documentation that the server has
 * for the name at the cursor, the same that a hover shows, opens below the line: its signature, its
 * description, its parameters and its examples, rendered from Markdown and there to read at length.
 *
 * There is one provider for all servers. It answers after the providers that are made for one language
 * (the CSS and HTML docs), which have more to say about their own.
 */
define(function (require, exports, module) {

    const EditorManager   = require("editor/EditorManager"),
        Commands          = require("command/Commands"),
        InlineWidget      = require("editor/InlineWidget").InlineWidget,
        HoverProvider     = require("languageTools/HoverProvider"),
        KeyEvent          = require("utils/KeyEvent"),
        NativeApp         = require("utils/NativeApp"),
        Strings           = require("strings");

    // Below the providers that are registered with the default priority of 0.
    const PROVIDER_PRIORITY = -10;
    // A server that has started may still be reading the project, and answers late until it has.
    let requestTimeoutMs = 5000;
    // The docs take the height of what they say, up to this. Longer ones scroll.
    const MAX_DOCS_HEIGHT = 360;
    // room for the padding above and below the docs
    const WIDGET_PADDING = 24;
    const SCROLL_LINE_HEIGHT = 40;

    let _getClients = null;
    let _isRegistered = false;

    /**
     * The inline widget that shows the docs. It is read only: there is nothing in it to edit.
     * @constructor
     * @param {string} html the docs, as safe HTML
     * @extends {InlineWidget}
     */
    function QuickDocsViewer(html) {
        InlineWidget.call(this);
        // tabindex: so that a click can put the focus in it, for its keys and for Escape to close it
        this.$scroller = $("<div class='lsp-quick-docs-scroller lsp-hover-quickview' tabindex='0'/>").html(html);
        this.$wrapper = $("<div class='lsp-quick-docs'/>").append(this.$scroller);
        this.$htmlContent.append(this.$wrapper);
        this._sizeToContent = this._sizeToContent.bind(this);
        this._onKeydown = this._onKeydown.bind(this);
        this.$scroller.on("mousewheel", this._onWheel.bind(this));
        this.$scroller.on("click", "a", function (event) {
            // a link of the docs opens in the browser, and never in the app window
            event.preventDefault();
            const href = $(event.currentTarget).attr("href") || "";
            if (/^https?:\/\//i.test(href)) {
                NativeApp.openURLInDefaultBrowser(href);
            }
        });
    }
    QuickDocsViewer.prototype = Object.create(InlineWidget.prototype);
    QuickDocsViewer.prototype.constructor = QuickDocsViewer;
    QuickDocsViewer.prototype.parentClass = InlineWidget.prototype;
    // The docs are read while the code is written: the focus stays in the host editor, and Quick Docs
    // on the same line, or Escape, closes them from there.
    QuickDocsViewer.prototype.toggleCommandId = Commands.TOGGLE_QUICK_DOCS;
    QuickDocsViewer.prototype.$wrapper = null;
    QuickDocsViewer.prototype.$scroller = null;

    /**
     * Keep a scroll of the docs from scrolling the editor around them, which makes the docs hard to
     * read. At the top or the bottom of the docs, the scroll goes nowhere.
     */
    QuickDocsViewer.prototype._onWheel = function (event) {
        const scroller = this.$scroller[0];
        if (scroller.clientHeight >= scroller.scrollHeight) {
            // nothing to scroll here: the editor scrolls as usual
            return;
        }
        const scrollingUp = event.originalEvent.wheelDeltaY > 0;
        event.stopPropagation();
        if ((scrollingUp && scroller.scrollTop === 0) ||
                (!scrollingUp && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight)) {
            event.preventDefault();
        }
    };

    /** The arrow and page keys scroll the docs. */
    QuickDocsViewer.prototype._onKeydown = function (event) {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
            return;
        }
        const scroller = this.$scroller[0];
        const lowest = scroller.scrollHeight - scroller.clientHeight;
        let scrollTop;
        switch (event.keyCode) {
        case KeyEvent.DOM_VK_UP:
            scrollTop = scroller.scrollTop - SCROLL_LINE_HEIGHT;
            break;
        case KeyEvent.DOM_VK_DOWN:
            scrollTop = scroller.scrollTop + SCROLL_LINE_HEIGHT;
            break;
        case KeyEvent.DOM_VK_PAGE_UP:
            scrollTop = scroller.scrollTop - scroller.clientHeight;
            break;
        case KeyEvent.DOM_VK_PAGE_DOWN:
            scrollTop = scroller.scrollTop + scroller.clientHeight;
            break;
        default:
            return;
        }
        scroller.scrollTop = Math.max(0, Math.min(lowest, scrollTop));
        event.stopPropagation();
        event.preventDefault();
    };

    QuickDocsViewer.prototype._sizeToContent = function () {
        const height = Math.min(this.$scroller[0].scrollHeight, MAX_DOCS_HEIGHT);
        this.$scroller.css("max-height", MAX_DOCS_HEIGHT + "px");
        this.hostEditor.setInlineWidgetHeight(this, height + WIDGET_PADDING, true);
    };

    QuickDocsViewer.prototype.onAdded = function () {
        QuickDocsViewer.prototype.parentClass.onAdded.apply(this, arguments);
        // now, and whenever the width may have changed, as the text wraps
        this._sizeToContent();
        $(window).on("resize", this._sizeToContent);
        // the arrow and page keys scroll the docs once a click has put the focus in them
        this.$wrapper[0].addEventListener("keydown", this._onKeydown, true);
    };

    QuickDocsViewer.prototype.onClosed = function () {
        QuickDocsViewer.prototype.parentClass.onClosed.apply(this, arguments);
        $(window).off("resize", this._sizeToContent);
        this.$wrapper[0].removeEventListener("keydown", this._onKeydown, true);
    };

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

    function _clientFor(editor) {
        const clients = _getClients ? _getClients() : [];
        return clients.find(client => client.servesDocument(editor)) || null;
    }

    /**
     * The inline docs provider. See EditorManager.registerInlineDocsProvider for what it may return.
     * @param {Editor} hostEditor
     * @param {{line: number, ch: number}} pos
     * @return {?($.Promise|string)}
     */
    function quickDocsProvider(hostEditor, pos) {
        const client = _clientFor(hostEditor);
        if (!client) {
            return null;
        }
        const capabilities = client.getServerCapabilities();
        if (!capabilities) {
            // registered, and not through its start yet
            return Strings.LSP_QUICK_DOCS_SERVER_STARTING;
        }
        if (!capabilities.hoverProvider) {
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
        const request = new Promise(function (resolve, reject) {
            client.requestHover({ filePath: hostEditor.document.file.fullPath, cursorPos: sel.start })
                .done(resolve).fail(reject);
        });
        _withTimeout(request, requestTimeoutMs).then(function (hover) {
            const html = hover && HoverProvider.renderContents(hover.contents);
            if (!html) {
                // the server has nothing to say about this name: the usual "no Quick Docs here"
                result.reject();
                return;
            }
            const viewer = new QuickDocsViewer(html);
            viewer.load(hostEditor);
            result.resolve(viewer);
        }).catch(function (err) {
            result.reject(err && err.message === "timeout" ? Strings.LSP_QUICK_DOCS_SERVER_BUSY : undefined);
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
            EditorManager.registerInlineDocsProvider(quickDocsProvider, PROVIDER_PRIORITY);
        }
    }

    exports.init = init;
    // for unit tests
    exports._quickDocsProvider = quickDocsProvider;
    exports._QuickDocsViewer = QuickDocsViewer;
    exports._MAX_DOCS_HEIGHT = MAX_DOCS_HEIGHT;
    exports._setRequestTimeoutForTests = function (ms) {
        requestTimeoutMs = ms;
    };
});
