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
 * HoverProvider - shows LSP `textDocument/hover` documentation on mouse hover via the
 * QuickViewManager. This is the one provider the legacy DefaultProviders did not have.
 *
 * @module languageTools/HoverProvider
 */
define(function (require, exports, module) {


    // Hover styling lives in src/styles/brackets.less (.lsp-hover-quickview) so it tracks the
    // active light/dark theme.
    const marked = require("thirdparty/marked.min"),
        CommandManager = require("command/CommandManager"),
        Commands = require("command/Commands"),
        KeyBindingManager = require("command/KeyBindingManager"),
        QuickViewManager = require("features/QuickViewManager"),
        Strings = require("strings"),
        Metrics = require("utils/Metrics");

    /**
     * Convert LSP hover `contents` (MarkupContent | MarkedString | string | array of those)
     * into a single markdown string.
     */
    function _contentsToMarkdown(contents) {
        if (!contents) {
            return "";
        }
        if (typeof contents === "string") {
            return contents;
        }
        if (Array.isArray(contents)) {
            return contents.map(_contentsToMarkdown).filter(Boolean).join("\n\n---\n\n");
        }
        if (contents.kind) {
            // MarkupContent { kind: 'markdown' | 'plaintext', value }
            return contents.value || "";
        }
        if (contents.language) {
            // MarkedString { language, value }
            return "```" + contents.language + "\n" + (contents.value || "") + "\n```";
        }
        return contents.value || "";
    }

    // Syntax-highlight the fenced code blocks (the type/function signature) using the globally
    // available highlight.js, so the signature reads like code instead of flat monospace. The app
    // ships the github-dark hljs theme, so the signature block is rendered on a dark chip in both
    // light and dark editor themes (see .lsp-hover-quickview pre in brackets.less).
    function _highlightCode(html) {
        const hljs = (typeof Phoenix !== "undefined") && Phoenix.libs && Phoenix.libs.hljs;
        if (!hljs) {
            return html;
        }
        const $wrap = $("<div>").html(html);
        $wrap.find("pre > code").each(function () {
            const $code = $(this);
            const match = ($code.attr("class") || "").match(/language-([\w-]+)/);
            const lang = match && match[1];
            if (lang && hljs.getLanguage(lang)) {
                try {
                    $code.html(hljs.highlight($code.text(), { language: lang }).value).addClass("hljs");
                } catch (e) {
                    // leave the block unhighlighted on any hljs error
                }
            }
        });
        return $wrap.html();
    }

    // Elements that run code, or that bring in a page or a plugin that can.
    const SCRIPT_ELEMENTS = "script, iframe, frame, object, embed, base, meta";
    const URL_ATTRIBUTES = ["href", "src", "xlink:href", "action", "formaction"];
    // Addresses that run code when they are followed or loaded.
    const SCRIPT_URL = /^\s*(javascript|vbscript|data)\s*:/i;
    // A picture that is written out in its address is a picture and runs nothing. Not an SVG one,
    // which can have a script in it.
    const INLINE_PICTURE_URL = /^\s*data:image\/(png|jpe?g|gif|webp|avif|bmp)[;,]/i;

    /**
     * Take what can run code out of the HTML of rendered documentation. Documentation comes from the
     * comments of whatever code the server reads, the dependencies of a project included, and Markdown
     * lets HTML through as it is, so a comment could have put a script into the app window. The HTML is
     * read in a document of its own, where nothing runs, and loses its script elements, its event
     * handler attributes and its addresses that run code. Everything else stays: text, links, pictures.
     * @param {string} html
     * @return {string}
     */
    function _sanitizeHtml(html) {
        const doc = new DOMParser().parseFromString("<body>" + html + "</body>", "text/html");
        doc.querySelectorAll(SCRIPT_ELEMENTS).forEach(function (element) {
            element.remove();
        });
        doc.body.querySelectorAll("*").forEach(function (element) {
            Array.from(element.attributes).forEach(function (attribute) {
                const name = attribute.name.toLowerCase();
                if (name.startsWith("on") || name === "srcdoc") {
                    element.removeAttribute(attribute.name);
                } else if (URL_ATTRIBUTES.includes(name) && SCRIPT_URL.test(attribute.value) &&
                        !(name === "src" && element.tagName === "IMG" && INLINE_PICTURE_URL.test(attribute.value))) {
                    element.removeAttribute(attribute.name);
                }
            });
        });
        return doc.body.innerHTML;
    }

    /**
     * Render the `contents` of an LSP hover as safe HTML, with its code blocks highlighted.
     * @param {Object|string|Array} contents MarkupContent, MarkedString, a string, or an array of those
     * @return {?string} null when there is nothing to show
     */
    function _renderContents(contents) {
        const markdown = _contentsToMarkdown(contents);
        if (!markdown || !markdown.trim()) {
            return null;
        }
        try {
            return _highlightCode(_sanitizeHtml(marked.parse(markdown)));
        } catch (e) {
            return null;
        }
    }

    /**
     * Build one clickable action row (icon + label + optional shortcut). Clicking places the cursor
     * at the hovered position, dismisses the hover popup, then runs the command - so jump/find
     * operate on the symbol the user hovered, not wherever the cursor happened to be.
     */
    function _action(iconClass, label, commandId, editor, pos, alignRight) {
        const $action = $("<div>").addClass("lsp-hover-action").attr("tabindex", "0");
        if (alignRight) {
            $action.addClass("lsp-hover-action--end");
        }
        $("<i>").addClass(iconClass + " lsp-hover-action-icon").appendTo($action);
        $("<span>").addClass("lsp-hover-action-label").text(label).appendTo($action);
        // The keyboard shortcut is surfaced as a tooltip (not inline) to keep the row compact.
        const shortcut = KeyBindingManager.getKeyBindingsDisplay(commandId);
        $action.attr("title", shortcut ? (label + " (" + shortcut + ")") : label);
        function run(e) {
            if (e) {
                e.preventDefault();
                e.stopPropagation();
            }
            QuickViewManager.hideQuickView();
            editor.setCursorPos(pos.line, pos.ch);
            editor.focus();
            CommandManager.execute(commandId);
        }
        $action.on("click", run);
        $action.on("keydown", function (e) {
            if (e.keyCode === 13 || e.keyCode === 32) { // Enter / Space
                run(e);
            }
        });
        return $action;
    }

    /**
     * Build the action footer (Go to Definition / Find Usages), gated on what the server supports.
     * @return {?jQuery} the actions element, or null when no action is available.
     */
    function _buildActions(client, editor, pos) {
        const caps = client.getServerCapabilities() || {};
        const $actions = $("<div>").addClass("lsp-hover-actions");
        let count = 0;
        if (caps.definitionProvider) {
            $actions.append(_action("fa-solid fa-arrow-right", Strings.CMD_JUMPTO_DEFINITION,
                Commands.NAVIGATE_JUMPTO_DEFINITION, editor, pos));
            count++;
        }
        if (caps.referencesProvider) {
            $actions.append(_action("fa-solid fa-magnifying-glass", Strings.FIND_ALL_REFERENCES,
                Commands.CMD_FIND_ALL_REFERENCES, editor, pos, true));
            count++;
        }
        return count ? $actions : null;
    }

    /**
     * @param {Object} client - a LanguageClient from LSPClient.js
     */
    function HoverProvider(client) {
        this.client = client;
        this.QUICK_VIEW_NAME = "lsp.hover." + client.serverId;
    }

    HoverProvider.prototype.getQuickView = function (editor, pos, token, line) {
        const self = this;
        return new Promise(function (resolve, reject) {
            // servesDocument: quick-view providers are selected by the language at the hover position
            // (e.g. "javascript" inside an HTML <script>), so without this check we'd request hover
            // for a document the server never syncs and it would fail.
            if (!self.client || !self.client.servesDocument(editor) ||
                    !self.client.getServerCapabilities() ||
                    !self.client.getServerCapabilities().hoverProvider) {
                reject();
                return;
            }
            const filePath = editor.document.file._path;
            self.client.requestHover({ filePath: filePath, cursorPos: pos })
                .done(function (hover) {
                    const html = hover && _renderContents(hover.contents);
                    if (!html) {
                        reject();
                        return;
                    }
                    let start = { line: pos.line, ch: token.start };
                    let end = { line: pos.line, ch: token.end };
                    if (hover.range) {
                        start = { line: hover.range.start.line, ch: hover.range.start.character };
                        end = { line: hover.range.end.line, ch: hover.range.end.character };
                    }
                    const $content = $("<div>").addClass("lsp-hover-quickview");
                    $("<div>").addClass("lsp-hover-doc").html(html).appendTo($content);
                    const $actions = _buildActions(self.client, editor, pos);
                    if ($actions) {
                        $content.append($actions);
                    }
                    // Batched: fires on every dwell that produces a hover popup.
                    Metrics.countEventBatched(Metrics.EVENT_TYPE.LSP, "hover",
                        "Ok." + self.client._metricLabel);
                    resolve({
                        start: start,
                        end: end,
                        content: $content
                    });
                })
                .fail(function (err) {
                    // requestHover rejects bare when there's simply nothing to show - only a
                    // real request failure is a health signal.
                    if (err) {
                        Metrics.countEvent(Metrics.EVENT_TYPE.LSP, "hover",
                            "Fail." + self.client._metricLabel);
                    }
                    reject();
                });
        });
    };

    exports.HoverProvider = HoverProvider;
    exports.renderContents = _renderContents;
    // for unit tests
    exports._sanitizeHtml = _sanitizeHtml;
});
