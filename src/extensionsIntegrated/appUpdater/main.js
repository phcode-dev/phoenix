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

/*global logger, path*/

/**
 * The editor's part in app updates of the desktop app, which is small: the Help > Check for Updates command,
 * and telling the updater what it cannot know by itself (the theme, and whether usage data may be sent).
 *
 * The updater itself is not part of the editor. It is a page of its own that the desktop shell loads once for
 * the whole app, see src/desktop-updater/updater.js. It checks for updates, downloads and installs them, and
 * shows its state in the tab strip. Project tabs have nothing to coordinate.
 */
define(function (require, exports, module) {
    const AppInit = require("utils/AppInit"),
        Commands = require("command/Commands"),
        CommandManager = require("command/CommandManager"),
        Menus = require("command/Menus"),
        Strings = require("strings"),
        ThemeManager = require("view/ThemeManager"),
        PreferencesManager = require("preferences/PreferencesManager");

    // the setting of the Health Data extension: usage data is sent unless the user turned it off
    const PREF_HEALTH_DATA_TRACKING = "healthDataTracking";
    const healthDataPrefs = PreferencesManager.getExtensionPrefs("healthData");

    function _sendSettings() {
        const theme = ThemeManager.getCurrentTheme();
        window.electronAPI.updaterCommand("settings", {
            darkTheme: !!(theme && theme.dark),
            metricsDisabled: healthDataPrefs.get(PREF_HEALTH_DATA_TRACKING) === false
        }).catch(err => console.error("Could not send the settings to the app updater", err));
    }

    // What the updater of older versions, which was part of the editor, left in the view state.
    const OLD_KEY_LAST_UPDATE_DESCRIPTION = "PH_LAST_UPDATE_DESCRIPTION",
        OLD_KEY_UPDATE_AVAILABLE = "PH_UPDATE_AVAILABLE",
        OLD_KEY_LAST_UPDATE_CHECK_TIME = "PH_LAST_UPDATE_CHECK_TIME";

    /**
     * One time, on the first start after an update that an older version installed: that version noted the
     * update in the view state of the editor, where the updater page cannot see it. Hands the note over, so
     * that "what's new" is shown for this update too, and removes the old state.
     */
    function _handOverUpdateOfOldUpdater() {
        const lastUpdate = PreferencesManager.getViewState(OLD_KEY_LAST_UPDATE_DESCRIPTION);
        if (lastUpdate && lastUpdate.updateVersion === Phoenix.metadata.apiVersion) {
            window.electronAPI.updaterCommand("updated", {
                version: lastUpdate.updateVersion,
                notes: lastUpdate.releaseNotesMarkdown || ""
            }).catch(err => console.error("Could not tell the app updater about the update", err));
        }
        for (const key of [OLD_KEY_LAST_UPDATE_DESCRIPTION, OLD_KEY_UPDATE_AVAILABLE, OLD_KEY_LAST_UPDATE_CHECK_TIME]) {
            // null is how the old updater cleared them too
            if (PreferencesManager.getViewState(key)) {
                PreferencesManager.setViewState(key, null);
            }
        }
    }

    function checkForUpdates() {
        return window.electronAPI.updaterCommand("check");
    }

    AppInit.appReady(function () {
        // only with a desktop shell that has the updater page
        if (!window.__ELECTRON__ || !window.electronAPI.updaterCommand || Phoenix.isTestWindow) {
            return;
        }
        CommandManager.register(Strings.CMD_CHECK_FOR_UPDATE, Commands.HELP_CHECK_UPDATES, checkForUpdates,
            { supportsDesignMode: true });
        const helpMenu = Menus.getMenu(Menus.AppMenuBar.HELP_MENU);
        helpMenu.addMenuItem(Commands.HELP_CHECK_UPDATES, "", Menus.AFTER, Commands.HELP_GET_INVOLVED);
        _sendSettings();
        _handOverUpdateOfOldUpdater();
        ThemeManager.on(ThemeManager.EVENT_THEME_CHANGE, _sendSettings);
        healthDataPrefs.on("change", PREF_HEALTH_DATA_TRACKING, _sendSettings);
    });
});
