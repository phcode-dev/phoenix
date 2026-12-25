/*
 * GNU AGPL-3.0 License
 *
 * Copyright (c) 2021 - present core.ai . All rights reserved.
 * Original work Copyright (c) 2012 - 2021 Adobe Systems Incorporated. All rights reserved.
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

define(function (require, exports, module) {


    // Load dependent modules
    var EditorManager       = require("editor/EditorManager"),
        EventDispatcher     = require("utils/EventDispatcher"),
        KeyEvent            = require("utils/KeyEvent"),
        StringUtils         = require("utils/StringUtils"),
        Strings             = require("strings");

    // key names, the same in every language
    const KEY_CLOSE = "Esc",
        KEY_CLOSE_ALL = "Shift+Esc";

    /**
     * @constructor
     *
     */
    function InlineWidget() {
        var self = this;

        // create the outer wrapper div
        this.htmlContent = window.document.createElement("div");
        this.$htmlContent = $(this.htmlContent).addClass("inline-widget").attr("tabindex", "-1");
        this.$htmlContent.append("<div class='shadow top' />")
            .append("<div class='shadow bottom' />")
            .append("<a href='#' class='close no-focus'>&times;</a>");

        // create the close button
        this.$closeBtn = this.$htmlContent.find(".close");
        this.$closeBtn.attr("title",
            StringUtils.format(Strings.INLINE_WIDGET_CLOSE_TITLE, KEY_CLOSE, KEY_CLOSE_ALL));
        this.$closeBtn.click(function (e) {
            if (e.shiftKey) {
                self._closeAllOfHost();
            } else {
                self.close();
            }
            e.stopImmediatePropagation();
        });

        this.$htmlContent.on("keydown", function (e) {
            if (e.keyCode === KeyEvent.DOM_VK_ESCAPE) {
                if (e.shiftKey) {
                    self._closeAllOfHost();
                } else {
                    self.close();
                }
                e.stopImmediatePropagation();
            }
        });
    }
    InlineWidget.prototype.htmlContent = null;

    /**
     * Closes all the inline widgets of the host editor, this one too: Shift with a click on the close
     * button, or with Escape. The host editor brings them back on Shift-Escape while its cursor stays.
     * @private
     */
    InlineWidget.prototype._closeAllOfHost = function () {
        const hostEditor = this.hostEditor;
        if (!hostEditor) {
            this.close();
            return;
        }
        hostEditor._closeInlineWidgetsByEscape(hostEditor.getInlineWidgets(), true);
        hostEditor.focus();
    };
    InlineWidget.prototype.$htmlContent = null;
    InlineWidget.prototype.id = null;
    InlineWidget.prototype.hostEditor = null;

    /**
     * For a widget that leaves the focus in the host editor when it opens: the id of the command that
     * opened it, Commands.TOGGLE_QUICK_EDIT or Commands.TOGGLE_QUICK_DOCS. That command then closes the
     * widget when the cursor is on its line, as it does for a widget that has the focus. Escape in the
     * host editor closes it too, as it closes every inline widget.
     * @type {?string}
     */
    InlineWidget.prototype.toggleCommandId = null;
    EventDispatcher.makeEventDispatcher(InlineWidget.prototype);

    /**
     * Initial height of inline widget in pixels. Can be changed later via hostEditor.setInlineWidgetHeight()
     * @type {number}
     */
    InlineWidget.prototype.height = 0;

    /**
     * Closes this inline widget and all its contained Editors
     * @return {$.Promise} A promise that's resolved when the widget is fully closed.
     */
    InlineWidget.prototype.close = function () {
        return EditorManager.closeInlineWidget(this.hostEditor, this);
        // closeInlineWidget() causes our onClosed() handler to be called
    };

    /**
     * @return {boolean} True if any part of the inline widget is focused
     */
    InlineWidget.prototype.hasFocus = function () {
        const focusedItem = window.document.activeElement,
            htmlContent = this.$htmlContent[0];
        const containsFocus = $.contains(htmlContent, focusedItem);
        return containsFocus || htmlContent === focusedItem;
    };

    /**
     * Called any time inline is closed, whether manually or automatically.
     */
    InlineWidget.prototype.onClosed = function () {
        this.trigger("close");
    };

    /**
     * Called once content is parented in the host editor's DOM. Useful for performing tasks like setting
     * focus or measuring content, which require htmlContent to be in the DOM tree.
     *
     * IMPORTANT: onAdded() MUST be overridden to call hostEditor.setInlineWidgetHeight() at least once to
     * set the initial height (required to animate it open). The widget will never open otherwise.
     */
    InlineWidget.prototype.onAdded = function () {
        this.trigger("add");
    };

    /**
     * @param {Editor} hostEditor
     */
    InlineWidget.prototype.load = function (hostEditor) {
        this.hostEditor = hostEditor;
    };

    /**
     * Called when the editor containing the inline is made visible.
     */
    InlineWidget.prototype.onParentShown = function () {
        // do nothing - base implementation
    };

    /**
     * Called when the parent editor does a full refresh--for example, when the font size changes.
     */
    InlineWidget.prototype.refresh = function () {
        // do nothing - base implementation
    };

    exports.InlineWidget = InlineWidget;

});
