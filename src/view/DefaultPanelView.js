/*
 * GNU AGPL-3.0 License
 *
 * Copyright (c) 2021 - present core.ai . All rights reserved.
 *
 * This program is free software: you can redistribute it and/or modify it under
 * the terms of the GNU Affero General Public License as published by the Free
 * Software Foundation, either version 3 of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY;
 * without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 * See the GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License along
 * with this program. If not, see https://opensource.org/licenses/AGPL-3.0.
 *
 */

/**
 * DefaultPanelView - A launcher panel shown in the bottom panel area when no
 * other panels are open. Provides quick-access buttons for common panels
 * (Problems, Find in Files, Git, Custom Snippets, Keyboard Shortcuts) and a
 * link to the documentation.
 *
 * @module view/DefaultPanelView
 */
define(function (require, exports, module) {

    const AppInit = require("utils/AppInit"),
        Commands = require("command/Commands"),
        CommandManager = require("command/CommandManager"),
        Strings = require("strings"),
        WorkspaceManager = require("view/WorkspaceManager"),
        PanelView = require("view/PanelView"),
        Metrics = require("utils/Metrics");

    /**
     * Descriptors for each launcher button.
     */
    const _panelButtons = [
        {
            id: "problems",
            iconSvg: "styles/images/panel-icon-problems.svg",
            label: Strings.CMD_VIEW_TOGGLE_PROBLEMS || "Problems",
            commandID: Commands.VIEW_TOGGLE_PROBLEMS
        },
        {
            id: "git",
            iconSvg: "styles/images/panel-icon-git.svg",
            label: Strings.GIT_PANEL_TITLE || "Git",
            commandID: Commands.CMD_GIT_TOGGLE_PANEL,
            nativeOnly: true
        },
        {
            id: "snippets",
            iconSvg: "styles/images/panel-icon-snippets.svg",
            label: Strings.CUSTOM_SNIPPETS_PANEL_TITLE || "Custom Snippets",
            commandID: Commands.CMD_CUSTOM_SNIPPETS_PANEL
        },
        {
            id: "shortcuts",
            iconSvg: "styles/images/panel-icon-shortcuts.svg",
            label: Strings.KEYBOARD_SHORTCUT_PANEL_TITLE || "Keyboard Shortcuts",
            commandID: Commands.HELP_TOGGLE_SHORTCUTS_PANEL
        },
        {
            id: "terminal",
            iconSvg: "styles/images/panel-icon-terminal.svg",
            label: "Terminal",
            commandID: Commands.VIEW_TERMINAL,
            nativeOnly: true
        }
    ];

    /** @type {Panel} The default panel instance */
    let _panel;

    /** @type {jQueryObject} The panel DOM element */
    let _$panel;

    function _buildButton(btn) {
        const $button = $('<button type="button" class="default-panel-btn"></button>')
            .attr("data-command", btn.commandID)
            .attr("data-btn-id", btn.id)
            .attr("title", btn.label);
        const $icon = $('<span class="panel-titlebar-icon" aria-hidden="true"></span>');
        const maskUrl = "url('" + btn.iconSvg + "')";
        $icon[0].style.maskImage = maskUrl;
        $icon[0].style.webkitMaskImage = maskUrl;
        return $button.append($icon, $('<span class="default-panel-btn-label"></span>').text(btn.label));
    }

    /**
     * Register a Quick Access launcher without making core depend on the extension that owns it.
     * @param {{id: string, commandID: string, label: string, iconSvg: string}} btn
     * @param {string=} beforeId
     * @return {function()} Removes the launcher.
     */
    function registerPanelButton(btn, beforeId) {
        const $button = _buildButton(btn);
        let registered = true;
        AppInit.appReady(function () {
            if (!registered) {
                return;
            }
            const $row = _$panel.find(".default-panel-buttons");
            const $before = $row.children().filter(function (index, button) {
                return button.dataset.btnId === beforeId;
            }).first();
            if ($before.length) {
                $button.insertBefore($before);
            } else {
                $row.append($button);
            }
        });
        return function () {
            registered = false;
            $button.remove();
        };
    }

    /**
     * Build the panel DOM.
     * @return {jQueryObject}
     * @private
     */
    function _buildPanelHTML() {
        let $panel = $('<div id="default-panel" class="bottom-panel"></div>');
        let $content = $('<div class="default-panel-content"></div>');
        let $heading = $('<div class="default-panel-heading"></div>')
            .text(Strings.BOTTOM_PANEL_DEFAULT_HEADING);
        $content.append($heading);

        let $buttonsRow = $('<div class="default-panel-buttons"></div>');

        _panelButtons.forEach(function (btn) {
            if (btn.nativeOnly && !Phoenix.isNativeApp) {
                return;
            }
            $buttonsRow.append(_buildButton(btn));
        });

        $content.append($buttonsRow);

        $panel.append($content);
        return $panel;
    }

    /**
     * Check whether Git is available for the current project.
     * The Git extension hides its toolbar icon with the "forced-hidden" class
     * when Git is not available (no binary, not a repo, extension disabled, etc.).
     * @return {boolean}
     * @private
     */
    function _isGitAvailable() {
        const $gitIcon = $("#git-toolbar-icon");
        return $gitIcon.length > 0 && !$gitIcon.hasClass("forced-hidden");
    }

    /**
     * Show or hide buttons based on current state.
     * On desktop, Git is always shown. On browser, it depends on availability.
     * @private
     */
    function _updateButtonVisibility() {
        if (!_$panel) {
            return;
        }
        if (!Phoenix.isNativeApp) {
            _$panel.find('.default-panel-btn[data-btn-id="git"]').toggle(_isGitAvailable());
        }
    }

    /**
     * Set up MutationObservers on the Git toolbar icon so that
     * button visibility updates live.
     * @private
     */
    function _observeStateChanges() {
        // Watch Git toolbar icon for class changes (forced-hidden added/removed)
        const gitIcon = document.getElementById("git-toolbar-icon");
        if (gitIcon) {
            const gitObserver = new MutationObserver(_updateButtonVisibility);
            gitObserver.observe(gitIcon, {attributes: true, attributeFilter: ["class"]});
        }
    }

    /**
     * Initialise the default panel. Called once at appReady.
     * @private
     */
    function _init() {
        _$panel = _buildPanelHTML();
        _panel = WorkspaceManager.createBottomPanel(
            WorkspaceManager.DEFAULT_PANEL_ID,
            _$panel,
            undefined,
            Strings.BOTTOM_PANEL_DEFAULT_TITLE,
            {iconSvg: "styles/images/app-drawer.svg"}
        );

        // Button click handler: execute the command to open the target panel.
        // The auto-hide listener (EVENT_PANEL_SHOWN) will close the default panel.
        _$panel.on("click", ".default-panel-btn", function (event) {
            const commandID = event.currentTarget.dataset.command;
            if (commandID) {
                CommandManager.execute(commandID);
            }
        });

        // The app-drawer button is defined in index.html; set its title here.
        const $drawerBtn = $("#app-drawer-button")
            .attr("title", Strings.BOTTOM_PANEL_DEFAULT_TITLE);

        $drawerBtn.on("click", function () {
            Metrics.countEvent(Metrics.EVENT_TYPE.UI, "toolbarBtn", "appDrawer");
            // Design mode collapses the editor and stretches live preview, which
            // leaves no room for the bottom tools panel. Exit design mode first
            // so the panel has somewhere to go.
            // TODO: revisit once the tools panel can float / overlay the live
            // preview without disrupting it, so users can peek at tools without
            // leaving design mode.
            if (WorkspaceManager.isInDesignMode()) {
                CommandManager.execute(Commands.VIEW_TOGGLE_DESIGN_MODE);
                _panel.show();
                return;
            }
            if (_panel.isVisible()) {
                _panel.hide();
            } else {
                _panel.show();
            }
        });

        // Drawer button reflects whether the Quick Access (default) panel is
        // the active visible panel. _switchToTab silently swaps active tabs
        // without firing PANEL_HIDDEN for the previous one, so we have to gate
        // the SHOWN handler on the panelID — relying on a HIDDEN event would
        // miss the case where another tab takes over from Quick Access.
        // The minimize-button "stuck selected" case is handled by PanelView
        // firing PANEL_HIDDEN with the default panel id, picked up below.
        PanelView.on(PanelView.EVENT_PANEL_SHOWN, function (event, panelID) {
            if (panelID === WorkspaceManager.DEFAULT_PANEL_ID) {
                _updateButtonVisibility();
            }
            $drawerBtn.toggleClass("selected-button", panelID === WorkspaceManager.DEFAULT_PANEL_ID);
        });

        PanelView.on(PanelView.EVENT_PANEL_HIDDEN, function (event, panelID) {
            if (panelID === WorkspaceManager.DEFAULT_PANEL_ID) {
                $drawerBtn.removeClass("selected-button");
            }
        });

        // Initial visibility update and set up live observers
        _updateButtonVisibility();
        _observeStateChanges();
    }

    AppInit.appReady(_init);

    exports.registerPanelButton = registerPanelButton;
});
