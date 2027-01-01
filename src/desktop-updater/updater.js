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

/*global AppConfig*/

/**
 * The app updater of the desktop (Electron) app.
 *
 * The desktop shell loads this page (../desktop-updater.html) once, hidden, when the app starts, and keeps it
 * for as long as the app runs. All of the update logic is here: the daily check, the download, the install at
 * quit and what the user sees. The editor takes no part in it, so project tabs have nothing to coordinate.
 *
 * What the shell does for this page (see app-updater.js in the phoenix-desktop repository):
 * - it shows the state this page reports (`electronAPI.updaterSetState`) as a chip at the right end of the tab
 *   strip of every window. A click on the chip shows this page as a tab, closing that tab hides the page
 *   again. The page keeps running either way.
 * - it passes on the commands of the editor (Help > Check for Updates) and its own (`onUpdaterCommand`).
 * - when the last window of the app is closing it sends `install-at-quit` and waits for `updaterQuitDone`.
 *
 * Updates are always automatic. There is no setting to turn them off for a user: an administrator can turn
 * them off for a machine (see utils/SystemConfigOverride.js, the file is read here too), and an install that
 * cannot replace itself only tells the user that a new version is there.
 */
define(function (require, exports, module) {
    const rawStrings = require("i18n!nls/strings"),
        marked = require("thirdparty/marked.min"),
        semver = require("thirdparty/semver.browser");

    const config = AppConfig.config;
    const urlParams = new URLSearchParams(window.location.search);
    // set by the scripted checks of the shell: no update check on its own and no metrics
    const IS_TEST = urlParams.get("updaterTest") === "true";

    const IS_WINDOWS = navigator.userAgent.includes("Windows"),
        IS_MAC = navigator.userAgent.includes("Macintosh"),
        IS_LINUX = !IS_WINDOWS && !IS_MAC;
    const PLATFORM = IS_WINDOWS ? "win" : (IS_MAC ? "mac" : "linux");

    const ONE_DAY_MS = 24 * 60 * 60 * 1000;
    const OVERRIDE_READ_TIMEOUT_MS = 5000;
    // at quit, how long the metrics of the install get to leave before the app is gone
    const QUIT_METRICS_FLUSH_MS = 1500;

    const KEY_LAST_CHECK_TIME = "PH_UPDATER_LAST_CHECK_TIME",
        // {version, notes}: the update that was scheduled, shown as "what's new" when that version starts
        KEY_SCHEDULED_UPDATE = "PH_UPDATER_SCHEDULED_UPDATE",
        // {version, notes, reason}: an install at quit that failed, shown when the app starts again
        KEY_FAILED_INSTALL = "PH_UPDATER_FAILED_INSTALL",
        KEY_METRICS_DISABLED = "PH_UPDATER_METRICS_DISABLED",
        KEY_DARK_THEME = "PH_UPDATER_DARK_THEME";

    const STATUS = {
        IDLE: "idle",
        CHECKING: "checking",
        // a new version is there, and this install cannot replace itself
        AVAILABLE: "available",
        DOWNLOADING: "downloading",
        // downloaded (linux: nothing to download), installs at quit
        READY: "ready",
        FAILED: "failed",
        // the first start of a new version
        UPDATED: "updated",
        UP_TO_DATE: "uptodate",
        // updates are off, or need rights this user does not have
        ADMIN: "admin",
        INSTALLING: "installing"
    };

    let Strings = {};
    let currentVersion = AppConfig.apiVersion;

    const state = {
        status: STATUS.IDLE,
        // version and release notes (markdown) of what the page is about
        version: null,
        notes: null,
        percent: 0,
        totalMB: 0,
        // text for the admin and the failed page
        message: "",
        // true when this page is on screen as the updater tab
        shown: false
    };
    let installPending = false;
    let checkRunning = null;
    let quitInstallRunning = null;

    // ---- text ----

    function _prepareStrings() {
        const appName = AppConfig.name || config.app_title;
        for (const key of Object.keys(rawStrings)) {
            const value = rawStrings[key];
            Strings[key] = typeof value === "string" ? value.replace(/{APP_NAME}/g, appName) : value;
        }
    }

    function format(text, ...args) {
        return String(text).replace(/{(\d+)}/g, (match, index) => (args[index] === undefined ? match : args[index]));
    }

    function escapeHTML(text) {
        const el = document.createElement("span");
        el.textContent = text === null || text === undefined ? "" : String(text);
        return el.innerHTML;
    }

    // ---- storage ----

    function _readStored(key) {
        try {
            return JSON.parse(localStorage.getItem(key));
        } catch (e) {
            return null;
        }
    }

    function _store(key, value) {
        if (value === null || value === undefined) {
            localStorage.removeItem(key);
        } else {
            localStorage.setItem(key, JSON.stringify(value));
        }
    }

    // ---- theme ----

    const osDarkTheme = window.matchMedia("(prefers-color-scheme: dark)");

    /** The theme the editor reported last (it is stored), and that of the OS until an editor has reported. */
    function _applyTheme() {
        const stored = _readStored(KEY_DARK_THEME);
        const dark = typeof stored === "boolean" ? stored : osDarkTheme.matches;
        document.documentElement.classList.toggle("light", !dark);
    }

    // ---- metrics ----
    // The same two services as the editor (utils/Metrics.js), with the same event names. Google Analytics only
    // takes events from a http(s) page, so they go through the hidden metrics page of the shell.

    const EVENT_TYPE_UPDATES = "update";
    let metricsStarted = false;

    function _metricsDisabled() {
        return IS_TEST || _readStored(KEY_METRICS_DISABLED) === true;
    }

    function _startMetrics() {
        if (metricsStarted || _metricsDisabled()) {
            return;
        }
        metricsStarted = true;
        // the queue of the core analytics library, until the library is loaded
        if (!window.analytics) {
            window.analytics = {
                _initData: [],
                loadStartTime: new Date().getTime(),
                event: function () { window.analytics._initData.push(arguments); },
                countEvent: function (t, c, s, n) { window.analytics._initData.push([t, c, s, n || 1, 0]); },
                valueEvent: function (t, c, s, v, n) { window.analytics._initData.push([t, c, s, n || 1, v || 0]); }
            };
        }
        const script = document.createElement("script");
        script.async = true;
        script.onload = function () {
            window.initAnalyticsSession(config.coreAnalyticsID, config.coreAnalyticsAppNameDesktop);
        };
        script.src = "https://unpkg.com/@aicore/core-analytics-client-lib/dist/analytics.min.js";
        document.head.appendChild(script);
    }

    function countEvent(action, label) {
        if (_metricsDisabled()) {
            return;
        }
        _startMetrics();
        try {
            window.analytics.countEvent(EVENT_TYPE_UPDATES, action, label, 1);
            window.electronAPI.sendHealthMetric({
                analyticsID: config.googleAnalyticsIDDesktop,
                events: [{
                    eventAct: `${EVENT_TYPE_UPDATES}.${action}.${label}`,
                    category: EVENT_TYPE_UPDATES,
                    label: label,
                    count: 1
                }]
            });
        } catch (e) {
            console.error("Could not send an update metric", e);
        }
    }

    // ---- the state the shell shows in the tab strip ----

    function _chipText() {
        switch (state.status) {
        case STATUS.AVAILABLE: return Strings.UPDATE_AVAILABLE_TITLE;
        case STATUS.DOWNLOADING: return format(Strings.UPDATER_CHIP_DOWNLOADING, state.percent);
        case STATUS.READY: return Strings.UPDATER_CHIP_READY;
        case STATUS.FAILED: return Strings.UPDATE_FAILED_TITLE;
        case STATUS.UPDATED: return format(Strings.UPDATER_UPDATED_TO, state.version);
        case STATUS.INSTALLING: return Strings.UPDATE_INSTALLING;
        default: return "";
        }
    }

    function _reportState() {
        window.electronAPI.updaterSetState({
            status: state.status,
            // what the chip says. Empty: nothing to tell, the chip is hidden.
            chipText: _chipText(),
            // the name of the tab while this page is shown
            tabTitle: state.status === STATUS.UPDATED ? Strings.UPDATER_WHATS_NEW_TAB : Strings.UPDATER_TAB_TITLE,
            percent: state.status === STATUS.DOWNLOADING ? state.percent : 0,
            // the shell asks for the install at quit only when there is one
            installPending: installPending
        });
    }

    function setState(changes) {
        Object.assign(state, changes);
        _reportState();
        render();
    }

    // ---- the page ----

    function _notesHTML() {
        return state.notes ? `<div class="notes">${marked.parse(state.notes)}</div>` : "";
    }

    function _button(action, text, primary) {
        return `<button class="btn${primary ? " primary" : ""}" data-action="${action}">${escapeHTML(text)}</button>`;
    }

    function _text(text, quiet) {
        return `<p${quiet ? ' class="quiet"' : ""}>${escapeHTML(text)}</p>`;
    }

    /** A page has a title, its text, the buttons and then the release notes. */
    function _page(title, text, buttons, notes) {
        return `<h1 class="title">${escapeHTML(title)}</h1>${text}` +
            `${buttons ? `<div class="buttons">${buttons}</div>` : ""}${notes || ""}`;
    }

    function _pageHTML() {
        // linux installs from a terminal the user sees, and does not start the app again by itself
        const restartLabel = IS_LINUX ? Strings.UPDATER_QUIT_AND_UPDATE : Strings.UPDATER_RESTART_AND_UPDATE;
        switch (state.status) {
        case STATUS.CHECKING:
            return `<div class="center"><div class="spinner"></div>${_text(Strings.UPDATER_CHECKING)}</div>`;
        case STATUS.AVAILABLE:
            return _page(format(Strings.UPDATER_VERSION_AVAILABLE, state.version),
                _text(`${format(Strings.UPDATER_YOU_HAVE, currentVersion)} ${Strings.UPDATER_CANNOT_SELF_UPDATE}`, true),
                _button("download-page", Strings.GET_IT_NOW, true) + _button("close", Strings.UPDATE_LATER),
                _notesHTML());
        case STATUS.DOWNLOADING:
            return _page(format(Strings.UPDATER_DOWNLOADING_VERSION, state.version),
                `<p id="download-text">${escapeHTML(_downloadText())}</p>
                <div class="progress"><i id="download-bar" style="width:${state.percent}%"></i></div>` +
                _text(Strings.UPDATER_KEEP_WORKING, true), "", _notesHTML());
        case STATUS.READY:
            return _page(Strings.UPDATE_READY_RESTART_TITLE,
                _text(format(Strings.UPDATER_READY_MESSAGE, state.version)),
                _button("restart-now", restartLabel, true) + _button("close", Strings.UPDATER_LATER),
                _notesHTML());
        case STATUS.FAILED:
            return _page(Strings.UPDATE_FAILED_TITLE,
                `<div class="warn">${escapeHTML(state.message || Strings.UPDATER_FAILED_MESSAGE)}</div>`,
                _button("try-again", Strings.UPDATER_TRY_AGAIN, true) +
                _button("download-page", Strings.UPDATER_DOWNLOAD_FROM_WEBSITE),
                _notesHTML());
        case STATUS.UPDATED:
            return _page(Strings.UPDATE_WHATS_NEW,
                _text(format(Strings.UPDATER_UPDATED_MESSAGE, state.version)),
                _button("close", Strings.UPDATER_GOT_IT, true), _notesHTML());
        case STATUS.UP_TO_DATE:
            return _page(Strings.UPDATE_NOT_AVAILABLE_TITLE,
                _text(format(Strings.UPDATER_LATEST_VERSION, currentVersion)),
                _button("close", Strings.CLOSE), _notesHTML());
        case STATUS.ADMIN:
            return _page(Strings.UPDATE_MANAGED_BY_ADMIN_TITLE, _text(state.message),
                _button("close", Strings.CLOSE));
        case STATUS.INSTALLING:
            return `<div class="center"><div class="spinner"></div>
                <h1 class="title">${escapeHTML(Strings.UPDATE_INSTALLING)}</h1>
                ${_text(Strings.UPDATER_INSTALLING_MESSAGE)}</div>`;
        default:
            return "";
        }
    }

    function _downloadText() {
        if (!state.totalMB) {
            return Strings.UPDATE_DOWNLOADING;
        }
        return format(Strings.UPDATER_DOWNLOAD_PROGRESS, Math.floor(state.totalMB * state.percent / 100), state.totalMB);
    }

    let renderedStatus = null;
    function render() {
        const page = document.getElementById("page");
        if (!page) {
            return;
        }
        if (state.status === STATUS.DOWNLOADING && renderedStatus === STATUS.DOWNLOADING) {
            // only the numbers move, the rest of the page stays as it is (a text selection, the scroll place)
            const bar = document.getElementById("download-bar"), text = document.getElementById("download-text");
            if (bar && text) {
                bar.style.width = `${state.percent}%`;
                text.textContent = _downloadText();
                return;
            }
        }
        renderedStatus = state.status;
        page.innerHTML = _pageHTML();
        document.title = state.status === STATUS.UPDATED ? Strings.UPDATER_WHATS_NEW_TAB : Strings.UPDATER_TAB_TITLE;
    }

    /** Shows this page as the updater tab. focus: also makes it the tab the user sees. */
    function _showPage() {
        window.electronAPI.updaterShow();
    }

    function _closePage() {
        window.electronAPI.updaterHide();
    }

    // The page was hidden (the tab was closed, or another tab was picked). States that only answer the user
    // have nothing more to say then.
    function _onHidden() {
        state.shown = false;
        if ([STATUS.UPDATED, STATUS.UP_TO_DATE, STATUS.ADMIN, STATUS.CHECKING].includes(state.status)) {
            setState({ status: STATUS.IDLE, version: null, notes: null, message: "" });
        }
    }

    function _onPageClick(event) {
        const link = event.target.closest("a[href]");
        if (link) {
            // this page never navigates: links of the release notes open in the browser
            event.preventDefault();
            if (/^https?:/i.test(link.href)) {
                window.electronAPI.openExternal(link.href);
            }
            return;
        }
        const button = event.target.closest("button[data-action]");
        if (!button) {
            return;
        }
        switch (button.dataset.action) {
        case "close":
            _closePage();
            break;
        case "download-page":
            countEvent("dialog", `downloadPage${PLATFORM}`);
            window.electronAPI.openExternal(config.update_download_page);
            break;
        case "try-again":
            _store(KEY_FAILED_INSTALL, null);
            checkForUpdates(true);
            break;
        case "restart-now":
            countEvent("dialog", `restartNow${PLATFORM}`);
            window.electronAPI.updaterRestartNow();
            break;
        }
    }

    // ---- running a helper process (the update scripts in src-node/installer) ----

    const processListeners = new Map(); // instanceId -> {onLine, resolve, output, errors}
    let processEventsAttached = false;
    function _attachProcessEvents() {
        if (processEventsAttached) {
            return;
        }
        processEventsAttached = true;
        window.electronAppAPI.onProcessStdout((id, line) => {
            const listener = processListeners.get(id);
            if (listener) {
                listener.output.push(line);
                listener.onLine && listener.onLine(line);
            }
        });
        window.electronAppAPI.onProcessStderr((id, data) => {
            const listener = processListeners.get(id);
            if (listener) {
                listener.errors.push(data);
                console.error("update helper:", data);
            }
        });
        function done(id, code) {
            const listener = processListeners.get(id);
            if (listener) {
                processListeners.delete(id);
                listener.resolve({ code, output: listener.output, errors: listener.errors.join("") });
            }
        }
        window.electronAppAPI.onProcessClose((id, data) => done(id, data.code));
        window.electronAppAPI.onProcessError((id) => done(id, -1));
    }

    /**
     * Runs a program and waits for it to end. Never rejects.
     * @param {string} command
     * @param {string[]} args
     * @param {function(string)} [onLine] called for each line the program prints
     * @returns {Promise<{code: number, output: string[], errors: string}>} code is -1 if it did not start
     */
    function _runProcess(command, args, onLine) {
        _attachProcessEvents();
        return new Promise(resolve => {
            window.electronAppAPI.spawnProcess(command, args)
                .then(instanceId => {
                    processListeners.set(instanceId, { onLine, resolve, output: [], errors: [] });
                })
                .catch(err => {
                    console.error("Could not start update helper", command, err);
                    resolve({ code: -1, output: [], errors: String(err) });
                });
        });
    }

    /**
     * Runs one of the update scripts in src-node/installer with phnode.
     * @param {string} scriptName
     * @param {Object} params given to the script as json
     * @param {function(string)} [onLine]
     */
    async function _runInstallerScript(scriptName, params, onLine) {
        const phNodePath = await window.electronAPI.getPhNodePath();
        const srcNodePath = await window.electronAPI.getSrcNodePath();
        const sep = window.electronFSAPI.path.sep;
        const scriptPath = `${srcNodePath}${sep}installer${sep}${scriptName}`;
        return _runProcess(phNodePath, [scriptPath, JSON.stringify(params)], onLine);
    }

    // the folder the update is downloaded to
    async function _getInstallerDir() {
        const sep = window.electronFSAPI.path.sep;
        let appDataDir = await window.electronFSAPI.appLocalDataDir();
        if (!appDataDir.endsWith(sep)) {
            appDataDir = appDataDir + sep;
        }
        return `${appDataDir}installer`;
    }

    /**
     * Deletes the download of the last update (on Windows the setup exe stays behind after it has installed).
     * Called when the app is up to date: nothing is being downloaded or waiting to be installed then.
     */
    async function _cleanInstallerDirSilent() {
        if (IS_LINUX) {
            return;
        }
        try {
            await window.electronFSAPI.fsRmdir(await _getInstallerDir(), { recursive: true, force: true });
        } catch (e) {
            console.error("Could not delete the update download folder", e);
        }
    }

    // mac: /Applications/Phoenix Code.app, from the path of the binary in it
    async function _getMacAppPath() {
        const execPath = await window.electronAPI.getExecutablePath();
        const appEnd = execPath.indexOf(".app/");
        return appEnd === -1 ? null : execPath.substring(0, appEnd + 4);
    }

    // what the update scripts check the signature of the update against
    async function _getRunningAppPath() {
        return IS_MAC ? _getMacAppPath() : window.electronAPI.getExecutablePath();
    }

    // ---- the override file of an administrator (see utils/SystemConfigOverride.js) ----

    const OVERRIDE_FILE_NAME = "phoenix_override_config.json";
    const OVERRIDABLE_KEYS = ["app_update_url", "app_update_linux_installer_url", "app_update_disabled"];
    let overridesPromise = null;

    function _overrideFilePath() {
        if (IS_WINDOWS) {
            return `C:\\Program Files\\Phoenix Code Control\\${OVERRIDE_FILE_NAME}`;
        }
        if (IS_MAC) {
            return `/Library/Application Support/Phoenix Code Control/${OVERRIDE_FILE_NAME}`;
        }
        return `/etc/phoenix-code-control/${OVERRIDE_FILE_NAME}`;
    }

    /**
     * Reads the override file once per app run. Never rejects: a missing or broken file means no overrides.
     * @returns {Promise<Object>}
     */
    function getOverrides() {
        if (overridesPromise) {
            return overridesPromise;
        }
        overridesPromise = (async function () {
            try {
                const data = await Promise.race([
                    window.electronFSAPI.fsReadFile(_overrideFilePath()),
                    new Promise(resolve => setTimeout(() => resolve(null), OVERRIDE_READ_TIMEOUT_MS))
                ]);
                if (!data || data.__fsError) {
                    // the common case: no administrator has placed the file on this machine
                    return {};
                }
                const rawOverrides = JSON.parse(new TextDecoder().decode(data));
                const overrides = {};
                for (const key of OVERRIDABLE_KEYS) {
                    if (rawOverrides[key] !== undefined) {
                        overrides[key] = rawOverrides[key];
                    }
                }
                console.warn("System config override in effect for updates:", overrides);
                return overrides;
            } catch (e) {
                console.error("Error reading the system config override", e);
                return {};
            }
        }());
        return overridesPromise;
    }

    // ---- is there an update, and can this install take it ----

    async function _getUpdatePlatformKey() {
        const platformArch = await window.electronAPI.getPlatformArch();
        const os = IS_MAC ? "darwin" : (IS_LINUX ? "linux" : "windows");
        return `${os}-${platformArch}`;
    }

    /**
     * Reads the update manifest.
     * @returns {Promise<{shouldUpdate: boolean, version: string, notes: string, downloadURL: string,
     *     updatePlatform: string}>} rejects if the manifest could not be read
     */
    async function getUpdateDetails() {
        const updatePlatform = await _getUpdatePlatformKey();
        const overrides = await getOverrides();
        const response = await fetch(overrides.app_update_url || config.app_update_url, { cache: "no-store" });
        const manifest = response.ok ? await response.json() : null;
        if (!manifest || !manifest.version) {
            throw new Error(`No update manifest (http ${response.status})`);
        }
        const details = {
            shouldUpdate: semver.gt(manifest.version, currentVersion),
            version: manifest.version,
            notes: manifest.notes || "",
            downloadURL: null,
            updatePlatform
        };
        if (manifest.platforms && manifest.platforms[updatePlatform]) {
            details.downloadURL = manifest.platforms[updatePlatform].url;
        }
        return details;
    }

    async function _fileExists(platformPath) {
        try {
            const stat = await window.electronFSAPI.fsStat(platformPath);
            return !!stat && !stat.__fsError;
        } catch (e) {
            return false;
        }
    }

    // true if the user is in the Administrators group (the group, not an elevated process): the installer can
    // then ask for the rights with the Windows consent prompt
    async function _canWindowsUserElevate() {
        const result = await _runProcess("whoami", ["/groups", "/fo", "csv", "/nh"]);
        return result.code === 0 && result.output.join("\n").includes("S-1-5-32-544");
    }

    async function _isWindowsAllUsersInstall() {
        const execPath = await window.electronAPI.getExecutablePath();
        let homeDir = await window.electronFSAPI.homeDir();
        if (!homeDir.endsWith("\\")) {
            homeDir = homeDir + "\\";
        }
        return !execPath.toLowerCase().startsWith(homeDir.toLowerCase());
    }

    /**
     * Can this install replace itself?
     * Linux: the AppImage has to be in ~/.phoenix-code/ (where installer.sh puts it).
     * Windows: an installed app, not a portable copy. An install for all users needs a user who can get
     * administrator rights.
     * macOS: a packaged app that this user can replace.
     * @returns {Promise<{upgradable: boolean, needsAdmin: boolean}>}
     */
    async function getUpgradability() {
        try {
            const isPackaged = await window.electronAPI.isPackaged();
            if (IS_WINDOWS) {
                const execPath = await window.electronAPI.getExecutablePath();
                if (!isPackaged || !execPath) {
                    return { upgradable: false, needsAdmin: false };
                }
                const lastSep = execPath.lastIndexOf("\\");
                const installDir = execPath.substring(0, lastSep + 1);
                const appName = execPath.substring(lastSep + 1).replace(/\.exe$/i, "");
                if (!await _fileExists(`${installDir}Uninstall ${appName}.exe`)) {
                    return { upgradable: false, needsAdmin: false };
                }
                if (await _isWindowsAllUsersInstall() && !await _canWindowsUserElevate()) {
                    return { upgradable: false, needsAdmin: true };
                }
                return { upgradable: true, needsAdmin: false };
            }
            if (IS_MAC) {
                const appPath = await _getMacAppPath();
                if (!isPackaged || !appPath) {
                    return { upgradable: false, needsAdmin: false };
                }
                const result = await _runInstallerScript("electron-install-mac-update.js",
                    { checkWritable: true, runningAppPath: appPath });
                return { upgradable: result.code === 0, needsAdmin: false };
            }
            const installedPath = await window.electronAPI.getInstalledAppPath();
            if (!installedPath) {
                return { upgradable: false, needsAdmin: false };
            }
            let homeDir = await window.electronFSAPI.homeDir();
            if (!homeDir.endsWith("/")) {
                homeDir = homeDir + "/";
            }
            return { upgradable: installedPath.startsWith(`${homeDir}.phoenix-code/`), needsAdmin: false };
        } catch (e) {
            console.error(e);
            return { upgradable: false, needsAdmin: false };
        }
    }

    // ---- download and schedule ----

    function _updateFailed(reason, details) {
        console.error("Update failed:", reason);
        countEvent("fail", PLATFORM);
        installPending = false;
        setState({
            status: STATUS.FAILED,
            version: (details && details.version) || state.version,
            notes: (details && details.notes) || state.notes,
            message: ""
        });
    }

    function _scheduleUpdate(details) {
        installPending = true;
        _store(KEY_SCHEDULED_UPDATE, { version: details.version, notes: details.notes });
        countEvent("scheduled", PLATFORM);
        setState({ status: STATUS.READY, version: details.version, notes: details.notes });
    }

    /**
     * Windows and macOS: downloads the update while the user works on and schedules the install for the quit.
     * Linux has nothing to download: its installer script fetches the build when it runs at quit.
     */
    async function _downloadAndSchedule(details) {
        if (IS_LINUX) {
            _scheduleUpdate(details);
            return;
        }
        if (!details.downloadURL) {
            // the release has nothing for this platform
            _updateFailed(`no download for ${details.updatePlatform}`, details);
            return;
        }
        setState({ status: STATUS.DOWNLOADING, version: details.version, notes: details.notes, percent: 0, totalMB: 0 });
        countEvent("download", PLATFORM);
        // The app can quit at any time, which ends the download. With no check time noted while it runs, the
        // next start of the app checks at once and downloads again, and does not wait a day for it.
        _store(KEY_LAST_CHECK_TIME, null);
        const result = await _runInstallerScript("electron-download-update.js", {
            downloadURL: details.downloadURL,
            installerDir: await _getInstallerDir(),
            runningAppPath: await _getRunningAppPath()
        }, line => {
            // "progress:<percent>:<total MB>"
            if (line.startsWith("progress:")) {
                const [, percent, totalMB] = line.split(":");
                setState({ percent: Math.floor(Number(percent)) || 0, totalMB: Number(totalMB) || 0 });
            }
        });
        _store(KEY_LAST_CHECK_TIME, Date.now());
        if (result.code !== 0 || !result.output.some(line => line.startsWith("InstallerPath,"))) {
            _updateFailed(result.code === 2 ? `signature check: ${result.errors}` :
                `download exit ${result.code} ${result.errors}`, details);
            return;
        }
        countEvent("downloaded", PLATFORM);
        _scheduleUpdate(details);
    }

    /**
     * Checks for an update and takes it if there is one.
     * @param {boolean} [byUser] the user asked (Help > Check for Updates): the page is shown with the answer.
     *     A check the page runs on its own stays silent unless there is something to tell.
     */
    function checkForUpdates(byUser) {
        if (byUser) {
            _showPage();
        }
        if (checkRunning) {
            return checkRunning;
        }
        if ([STATUS.DOWNLOADING, STATUS.READY, STATUS.INSTALLING].includes(state.status)) {
            // already on its way, the page says so
            return Promise.resolve();
        }
        checkRunning = _check(byUser)
            .catch(err => {
                console.error("Error checking for updates", err);
                countEvent("fail", `Unknown${PLATFORM}`);
                if (byUser) {
                    setState({ status: STATUS.FAILED, message: Strings.UPDATER_CHECK_FAILED_MESSAGE,
                        version: null, notes: null });
                } else if (state.status === STATUS.CHECKING) {
                    setState({ status: STATUS.IDLE });
                }
            })
            .finally(() => {
                checkRunning = null;
            });
        return checkRunning;
    }

    async function _check(byUser) {
        if (byUser) {
            setState({ status: STATUS.CHECKING, message: "" });
        }
        _store(KEY_LAST_CHECK_TIME, Date.now());
        const overrides = await getOverrides();
        if (overrides.app_update_disabled === true) {
            // an administrator has turned the updates of this machine off
            setState(byUser ? { status: STATUS.ADMIN, message: Strings.UPDATE_DISABLED_BY_ADMIN_MESSAGE } :
                { status: STATUS.IDLE });
            return;
        }
        const details = await getUpdateDetails();
        if (!details.shouldUpdate) {
            _cleanInstallerDirSilent();
            if (byUser) {
                // the notes of the manifest are those of its version: shown if that is the version in use
                setState({ status: STATUS.UP_TO_DATE, version: currentVersion,
                    notes: details.version === currentVersion ? details.notes : null });
            } else if (state.status === STATUS.CHECKING || state.status === STATUS.AVAILABLE) {
                setState({ status: STATUS.IDLE });
            }
            return;
        }
        const upgradability = await getUpgradability();
        if (upgradability.needsAdmin) {
            // Installed for all users of the computer, and this user cannot get the administrator rights that
            // the installer needs. Do not nag: only say so when the user asks.
            setState(byUser ? { status: STATUS.ADMIN, message: Strings.UPDATE_NEEDS_ADMIN_MESSAGE } :
                { status: STATUS.IDLE });
            return;
        }
        if (!upgradability.upgradable) {
            countEvent("dialog", `nonUpgradable${PLATFORM}`);
            setState({ status: STATUS.AVAILABLE, version: details.version, notes: details.notes });
            return;
        }
        countEvent("auto", `silent${PLATFORM}`);
        await _downloadAndSchedule(details);
    }

    // ---- install at quit ----

    function _getDefaultLinuxInstallerURL() {
        if (config.environment === "dev" || config.environment === "stage") {
            return "https://updates.phcode.io/linux/installer-latest-experimental-build.sh";
        }
        return "https://updates.phcode.io/linux/installer.sh";
    }

    /**
     * Linux: runs the installer script in a terminal, so that sudo and other prompts of the script work. The
     * terminal is the install UI. Resolves when the terminal was started.
     *
     * The url is taken as given. What it points at is piped into bash, so cleaning the url would buy nothing:
     * what makes it trustworthy is that only an administrator can create the file that names it.
     */
    async function _launchLinuxUpdater() {
        const overrides = await getOverrides();
        const scriptUrl = overrides.app_update_linux_installer_url || _getDefaultLinuxInstallerURL();
        // Run in the terminal: fetch the installer from $UPDATE_URL and pipe it to bash, print the exit code,
        // and wait so that the user can read the output.
        const innerCmd = 'wget -qO- "$UPDATE_URL" | bash -s -- --upgrade; ec=$?; echo; ' +
            'echo "Installer exit code: $ec"; read -rp "Press Enter to close..."';
        // UPDATE_URL is an env var so that the url does not go through several layers of shell quoting.
        // nohup/disown: terminals that do not daemonize (xterm) still let this script return at once.
        const launcherScript = `
            export UPDATE_URL='${scriptUrl}'
            if command -v gnome-terminal >/dev/null 2>&1; then
                nohup gnome-terminal -- bash -c '${innerCmd}' >/dev/null 2>&1 &
            elif command -v konsole >/dev/null 2>&1; then
                nohup konsole -e bash -c '${innerCmd}' >/dev/null 2>&1 &
            elif command -v xterm >/dev/null 2>&1; then
                nohup xterm -e bash -c '${innerCmd}' >/dev/null 2>&1 &
            elif command -v x-terminal-emulator >/dev/null 2>&1; then
                nohup x-terminal-emulator -e bash -c '${innerCmd}' >/dev/null 2>&1 &
            else
                echo "No supported terminal emulator found" >&2
                exit 1
            fi
            disown
        `;
        const result = await _runProcess("/bin/bash", ["-c", launcherScript]);
        if (result.code !== 0) {
            throw new Error(`Failed to launch installer terminal (exit ${result.code}) ${result.errors}`);
        }
    }

    /** Windows: starts the downloaded setup exe, which installs after the app has closed. */
    async function _launchWindowsInstaller() {
        const installMode = await _isWindowsAllUsersInstall() ? "/allusers" : "/currentuser";
        const result = await _runInstallerScript("electron-launch-windows-installer.js", {
            installerDir: await _getInstallerDir(),
            runningAppPath: await _getRunningAppPath(),
            // `--updated` makes the installer show only its progress page
            installerArgs: ["--updated", installMode]
        });
        if (result.code !== 0) {
            throw new Error(`Could not start the installer (exit ${result.code}) ${result.errors}`);
        }
    }

    /** macOS: unpacks the downloaded app and puts it in place of the running one. This takes a while. */
    async function _installMacUpdate() {
        const result = await _runInstallerScript("electron-install-mac-update.js", {
            installerDir: await _getInstallerDir(),
            runningAppPath: await _getRunningAppPath()
        });
        if (result.code !== 0) {
            throw new Error(`Could not install the update (exit ${result.code}) ${result.errors}`);
        }
    }

    // the scripted checks of the shell replace this to see that the install ran, without installing anything
    let platformInstall = async function () {
        if (IS_WINDOWS) {
            await _launchWindowsInstaller();
        } else if (IS_MAC) {
            await _installMacUpdate();
        } else {
            await _launchLinuxUpdater();
        }
    };

    /**
     * The app is quitting: every window is closed or closing. Installs the scheduled update, if there is one.
     * The shell waits for the answer before it ends the app. Never rejects.
     * @returns {Promise<{installed: boolean}>}
     */
    function installAtQuit() {
        if (quitInstallRunning) {
            return quitInstallRunning;
        }
        quitInstallRunning = (async function () {
            if (!installPending) {
                return { installed: false };
            }
            installPending = false;
            setState({ status: STATUS.INSTALLING });
            console.log("Installing the update at quit");
            try {
                await platformInstall();
                countEvent("install", `launched${PLATFORM}`);
                await new Promise(resolve => setTimeout(resolve, IS_TEST ? 0 : QUIT_METRICS_FLUSH_MS));
                return { installed: true };
            } catch (err) {
                console.error("Failed to install the update at quit:", err);
                countEvent("install", `launchFailed${PLATFORM}`);
                // Nobody is there to read a message now. It is shown when the app starts again, with a way to
                // get the update by hand.
                _store(KEY_FAILED_INSTALL, {
                    version: state.version, notes: state.notes, reason: String((err && err.message) || err)
                });
                _store(KEY_SCHEDULED_UPDATE, null);
                await new Promise(resolve => setTimeout(resolve, IS_TEST ? 0 : QUIT_METRICS_FLUSH_MS));
                return { installed: false };
            }
        }());
        return quitInstallRunning;
    }

    // ---- start ----

    function _onCommand(command, data) {
        switch (command) {
        case "check":
            checkForUpdates(true);
            break;
        case "shown":
            state.shown = true;
            break;
        case "hidden":
            _onHidden();
            break;
        case "settings":
            // from the editor. The user turned the sending of usage data off or on:
            if (data && typeof data.metricsDisabled === "boolean") {
                _store(KEY_METRICS_DISABLED, data.metricsDisabled);
            }
            // and the theme of the editor, light or dark, which this page follows
            if (data && typeof data.darkTheme === "boolean") {
                _store(KEY_DARK_THEME, data.darkTheme);
                _applyTheme();
            }
            break;
        case "updated":
            // from the editor, once: this version was installed by the updater of an older version, which
            // kept its note where this page cannot read it. Shown as any other update that just went in.
            if (data && data.version && ![STATUS.DOWNLOADING, STATUS.READY, STATUS.INSTALLING, STATUS.UPDATED]
                .includes(state.status)) {
                countEvent("install", `done${PLATFORM}`);
                setState({ status: STATUS.UPDATED, version: String(data.version), notes: String(data.notes || "") });
                _showPage();
            }
            break;
        case "install-at-quit":
            installAtQuit().then(result => window.electronAPI.updaterQuitDone(result));
            break;
        }
    }

    /** What the last run of the app left behind: a new version that just started, or an install that failed. */
    function _showWhatLastRunLeft() {
        const scheduled = _readStored(KEY_SCHEDULED_UPDATE);
        const failed = _readStored(KEY_FAILED_INSTALL);
        if (scheduled && scheduled.version && !semver.gt(scheduled.version, currentVersion)) {
            // the version that was scheduled (or a later one) is running: the update is in
            _store(KEY_SCHEDULED_UPDATE, null);
            _store(KEY_FAILED_INSTALL, null);
            countEvent("install", `done${PLATFORM}`);
            setState({ status: STATUS.UPDATED, version: currentVersion, notes: scheduled.notes });
            // what changed matters more than the project they were in: shown in front
            _showPage();
            return true;
        }
        if (failed && failed.version && semver.gt(failed.version, currentVersion)) {
            console.error("The install of the update failed at the last quit:", failed.reason);
            _store(KEY_FAILED_INSTALL, null);
            setState({ status: STATUS.FAILED, version: failed.version, notes: failed.notes,
                message: Strings.UPDATER_INSTALL_FAILED_MESSAGE });
            return true;
        }
        _store(KEY_FAILED_INSTALL, null);
        return false;
    }

    function _checkIfDue() {
        if (!navigator.onLine) {
            return;
        }
        const lastCheckTime = _readStored(KEY_LAST_CHECK_TIME);
        if (lastCheckTime && (Date.now() - lastCheckTime) < ONE_DAY_MS) {
            return;
        }
        checkForUpdates(false);
    }

    async function init() {
        _prepareStrings();
        _applyTheme();
        osDarkTheme.addEventListener("change", _applyTheme);
        document.addEventListener("click", _onPageClick);
        try {
            currentVersion = await window.electronAPI.getAppVersion() || currentVersion;
        } catch (e) {
            console.error("Could not read the app version", e);
        }
        if (IS_TEST) {
            // the scripted checks drive the page themselves
            window.updaterTest = {
                STATUS, state, setState, checkForUpdates, installAtQuit,
                setInstallPending: function (pending) {
                    installPending = pending;
                    _reportState();
                },
                setPlatformInstall: function (fn) { platformInstall = fn; },
                scheduleUpdate: _scheduleUpdate
            };
        }
        window.electronAPI.onUpdaterCommand(_onCommand);
        render();
        _reportState();
        window.electronAPI.updaterReady();
        if (IS_TEST) {
            return;
        }
        _showWhatLastRunLeft();
        // warm the cache of the override file, it is needed at quit
        getOverrides();
        _checkIfDue();
        // an app that stays open for days still gets its daily check
        setInterval(_checkIfDue, ONE_DAY_MS / 24);
    }

    exports.init = init;
});
