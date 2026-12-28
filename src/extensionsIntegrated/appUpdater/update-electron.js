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

/*global logger*/

// App updater of the Electron app.
//
// All platforms read the same update json (`app_update_url`), which names the new version, the
// release notes and the file to install per platform, and show the same dialogs.
//
// Linux: nothing is downloaded here. At quit an online installer script is run in a terminal.
//
// Windows and macOS: the update is downloaded in the background with a node script
// (src-node/installer/electron-download-update.js) and installed when the app quits.
//  - Windows: the setup exe of the release. At quit it is started with `--updated` and it then only
//    shows its progress page. An install for all users of the computer asks for administrator
//    rights at that point, so such an install only offers the update to users who can get them.
//  - macOS: the `.app.tar.gz` of the release. At quit it is unpacked and put in place of the app.
//  - The update must have a valid code signature, or it is not installed. The publisher is not
//    compared with that of the running app.
//  - A portable copy, or an app the user cannot replace, opens the download page instead.

define(function (require, exports, module) {
    const AppInit = require("utils/AppInit"),
        Metrics = require("utils/Metrics"),
        Commands = require("command/Commands"),
        CommandManager  = require("command/CommandManager"),
        Menus = require("command/Menus"),
        Dialogs = require("widgets/Dialogs"),
        DefaultDialogs  = require("widgets/DefaultDialogs"),
        Strings     = require("strings"),
        marked = require('thirdparty/marked.min'),
        semver = require("thirdparty/semver.browser"),
        NotificationUI = require("widgets/NotificationUI"),
        TaskManager = require("features/TaskManager"),
        NativeApp           = require("utils/NativeApp"),
        StringUtils         = require("utils/StringUtils"),
        BootGreetings       = require("utils/BootGreetings"),
        SystemConfigOverride = require("utils/SystemConfigOverride"),
        PreferencesManager  = require("preferences/PreferencesManager");

    // Reserve a slot in the boot-greeting coordinator so the tour can wait
    // until the updater has either shown its "What's New" dialog (auto or
    // manual update) or decided not to. Unblocked once per boot.
    const UPDATER_GATE = "updater-electron";
    BootGreetings.registerBlocker(UPDATER_GATE);
    function _unblockUpdaterGate() {
        BootGreetings.unblockBlocker(UPDATER_GATE);
    }

    let updateTask, updatePendingRestart, updateFailed;

    const KEY_LAST_UPDATE_CHECK_TIME = "PH_LAST_UPDATE_CHECK_TIME",
        KEY_LAST_UPDATE_DESCRIPTION = "PH_LAST_UPDATE_DESCRIPTION",
        KEY_UPDATE_AVAILABLE = "PH_UPDATE_AVAILABLE";

    const PREFS_AUTO_UPDATE = "autoUpdate";
    let isAutoUpdateFlow = true;
    let updateScheduled = false;
    let cachedUpdateDetails = null;

    const IS_LINUX = brackets.platform === "linux";
    // why this install cannot update itself. Set by isUpgradableLocation()
    let needsAdminToUpdate = false;

    // ---- running a helper process (windows and mac update steps) ----
    const processListeners = new Map(); // instanceId -> {onLine, resolve}
    let processEventsAttached = false;
    function _attachProcessEvents() {
        if(processEventsAttached){
            return;
        }
        processEventsAttached = true;
        window.electronAppAPI.onProcessStdout((id, line) => {
            const listener = processListeners.get(id);
            if(listener){
                listener.output.push(line);
                listener.onLine && listener.onLine(line);
            }
        });
        window.electronAppAPI.onProcessStderr((id, data) => {
            const listener = processListeners.get(id);
            if(listener){
                listener.errors.push(data);
                console.error("update helper:", data);
            }
        });
        function done(id, code) {
            const listener = processListeners.get(id);
            if(listener){
                processListeners.delete(id);
                listener.resolve({code, output: listener.output, errors: listener.errors.join("")});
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
                    processListeners.set(instanceId, {onLine, resolve, output: [], errors: []});
                })
                .catch(err => {
                    console.error("Could not start update helper", command, err);
                    resolve({code: -1, output: [], errors: String(err)});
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

    // The folder the update is downloaded to. One for all windows: any of them can be the one
    // that installs the update at quit.
    async function _getInstallerDir() {
        const sep = window.electronFSAPI.path.sep;
        let appDataDir = await window.electronFSAPI.appLocalDataDir();
        if(!appDataDir.endsWith(sep)){
            appDataDir = appDataDir + sep;
        }
        return `${appDataDir}installer`;
    }

    /**
     * Deletes the download of the last update (on Windows the setup exe stays behind after it
     * has installed). Called when the app is up to date, as no window can be downloading or
     * waiting to install an update then.
     */
    async function _cleanInstallerDirSilent() {
        if(IS_LINUX){
            return;
        }
        try {
            await window.electronFSAPI.fsRmdir(await _getInstallerDir(), {recursive: true, force: true});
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
        return brackets.platform === "mac" ? _getMacAppPath() : window.electronAPI.getExecutablePath();
    }

    function showOrHideUpdateIcon() {
        if(updateScheduled && !updateTask) {
            updateTask = TaskManager.addNewTask(Strings.UPDATING_APP, Strings.UPDATING_APP_MESSAGE,
                `<i class="fa-solid fa-cogs"></i>`, {
                    noSpinnerNotification: isAutoUpdateFlow,
                    onSelect: function () {
                        if(updatePendingRestart){
                            Dialogs.showInfoDialog(Strings.UPDATE_READY_RESTART_TITLE,
                                Strings.UPDATE_READY_RESTART_INSTALL_MESSAGE);
                        } else if(updateFailed){
                            Dialogs.showInfoDialog(Strings.UPDATE_FAILED_TITLE, Strings.UPDATE_FAILED_MESSAGE);
                        } else {
                            Dialogs.showInfoDialog(Strings.UPDATING_APP, Strings.UPDATING_APP_DIALOG_MESSAGE);
                        }
                    }
                });
            if(!isAutoUpdateFlow) {
                updateTask.show();
            } else {
                updateTask.flashSpinnerForAttention();
            }
        }
        let updateAvailable = PreferencesManager.getViewState(KEY_UPDATE_AVAILABLE);
        if(updateAvailable){
            $("#update-notification").removeClass("forced-hidden");
        } else {
            $("#update-notification").addClass("forced-hidden");
        }
    }

    function fetchJSON(url) {
        return fetch(url)
            .then(response => {
                if (!response.ok) {
                    return null;
                }
                return response.json();
            });
    }

    async function getUpdatePlatformKey() {
        const platformArch = await Phoenix.app.getPlatformArch();
        let os = 'windows';
        if (brackets.platform === "mac") {
            os = "darwin";
        } else if (brackets.platform === "linux") {
            os = "linux";
        }
        return `${os}-${platformArch}`;
    }

    async function getUpdateDetails() {
        const updatePlatformKey = await getUpdatePlatformKey();
        const updateDetails = {
            shouldUpdate: false,
            updatePendingRestart: false,
            downloadURL: null,
            currentVersion: Phoenix.metadata.apiVersion,
            updateVersion: null,
            releaseNotesMarkdown: null,
            updatePlatform: updatePlatformKey
        };
        try{
            // an admin can point us at another update feed with the system wide
            // phoenix_override_config.json, see utils/SystemConfigOverride.js
            const overrideConfig = await SystemConfigOverride.getOverrides();
            const updateURL = overrideConfig.app_update_url || brackets.config.app_update_url;
            const updateMetadata = await fetchJSON(updateURL);
            // In Electron, binary version and loaded app version are always the same
            // since both are loaded at app start and only change after full restart
            const currentVersion = await window.electronAPI.getAppVersion();
            // no update file: nothing has been released for this channel yet
            if(updateMetadata && updateMetadata.version && semver.gt(updateMetadata.version, currentVersion)){
                console.log("Update available: ", updateMetadata, "Detected platform: ", updatePlatformKey);
                PreferencesManager.setViewState(KEY_UPDATE_AVAILABLE, true);
                updateDetails.shouldUpdate = true;
                updateDetails.updateVersion = updateMetadata.version;
                updateDetails.releaseNotesMarkdown = updateMetadata.notes;
                if(updateMetadata.platforms && updateMetadata.platforms[updatePlatformKey]){
                    updateDetails.downloadURL = updateMetadata.platforms[updatePlatformKey].url;
                }
            } else {
                console.log("no updates available for platform: ", updateDetails.updatePlatform);
                PreferencesManager.setViewState(KEY_UPDATE_AVAILABLE, false);
            }
            showOrHideUpdateIcon();
        } catch (e) {
            console.error("Error getting update metadata", e);
            logger.reportError(e, `Error getting app update metadata`);
            updateFailed = true;
            Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'fail', "Unknown"+Phoenix.platform);
        }
        return updateDetails;
    }

    async function _fileExists(platformPath) {
        try {
            const stat = await window.electronFSAPI.fsStat(platformPath);
            return !!stat && !stat.__fsError;
        } catch (e) {
            return false;
        }
    }

    // windows: can this user get administrator rights (member of the Administrators group)?
    async function _canWindowsUserElevate() {
        const result = await _runProcess("whoami", ["/groups", "/fo", "csv", "/nh"]);
        return result.code === 0 && result.output.join("\n").includes("S-1-5-32-544");
    }

    async function _isWindowsUpgradable() {
        const isPackaged = await window.electronAPI.isPackaged();
        const execPath = await window.electronAPI.getExecutablePath();
        if(!isPackaged || !execPath) {
            return false;
        }
        // the installer puts "Uninstall <app name>.exe" next to the app. A portable copy has none.
        const lastSep = execPath.lastIndexOf("\\");
        const installDir = execPath.substring(0, lastSep + 1);
        const appName = execPath.substring(lastSep + 1).replace(/\.exe$/i, "");
        if(!await _fileExists(`${installDir}Uninstall ${appName}.exe`)){
            return false;
        }
        if(await _isWindowsAllUsersInstall()){
            // the installer will ask for administrator rights
            needsAdminToUpdate = !await _canWindowsUserElevate();
            return !needsAdminToUpdate;
        }
        return true;
    }

    // windows: an install for the user is in the user's own folder, one for all users is not
    async function _isWindowsAllUsersInstall() {
        const execPath = await window.electronAPI.getExecutablePath();
        let homeDir = await window.electronFSAPI.homeDir();
        if (!homeDir.endsWith("\\")) {
            homeDir = homeDir + "\\";
        }
        return !execPath.toLowerCase().startsWith(homeDir.toLowerCase());
    }

    async function _isMacUpgradable() {
        const isPackaged = await window.electronAPI.isPackaged();
        const appPath = await _getMacAppPath();
        if(!isPackaged || !appPath) {
            return false;
        }
        const result = await _runInstallerScript("electron-install-mac-update.js",
            {checkWritable: true, runningAppPath: appPath});
        return result.code === 0;
    }

    /**
     * Check if we're at an upgradable location.
     * Linux: we require the AppImage to be in ~/.phoenix-code/ (the path the installer.sh writes to).
     * Windows: an installed app (not a portable copy). An install for all users needs a user
     * who can get administrator rights.
     * macOS: an app that this user can replace.
     */
    async function isUpgradableLocation() {
        try {
            if (brackets.platform === "win") {
                return await _isWindowsUpgradable();
            }
            if (brackets.platform === "mac") {
                return await _isMacUpgradable();
            }
            const installedPath = await window.electronAPI.getInstalledAppPath();
            if (!installedPath) {
                return false;
            }
            let homeDir = await window.electronFSAPI.homeDir();
            if (!homeDir.endsWith("/")) {
                homeDir = homeDir + "/";
            }
            const phoenixInstallDir = `${homeDir}.phoenix-code/`;
            return installedPath.startsWith(phoenixInstallDir);
        } catch (e) {
            console.error(e);
            return false;
        }
    }

    function _getButtons(isUpgradableLoc) {
        const updateLater =
            {className: Dialogs.DIALOG_BTN_CLASS_NORMAL, id: Dialogs.DIALOG_BTN_CANCEL, text: Strings.UPDATE_LATER };
        const getItNow =
            { className: Dialogs.DIALOG_BTN_CLASS_PRIMARY, id: Dialogs.DIALOG_BTN_OK, text: Strings.GET_IT_NOW };
        const updateOnExit =
            { className: Dialogs.DIALOG_BTN_CLASS_PRIMARY, id: Dialogs.DIALOG_BTN_OK, text: Strings.UPDATE_ON_EXIT };
        if(!isUpgradableLoc) {
            return [updateLater, getItNow];
        }
        return [updateLater, updateOnExit];
    }

    function _updateFailed(reason, showDialog) {
        console.error("App update failed:", reason);
        logger.reportErrorMessage(`Electron app update failed: ${reason}`);
        Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'fail', Phoenix.platform);
        updateFailed = true;
        updateScheduled = true; // keeps the failed task in the status bar
        showOrHideUpdateIcon();
        updateTask.setFailed();
        updateTask.setMessage(Strings.UPDATE_FAILED_TITLE);
        if(showDialog){
            Dialogs.showInfoDialog(Strings.UPDATE_FAILED_TITLE, Strings.UPDATE_FAILED_MESSAGE);
        }
    }

    /**
     * Windows and macOS: downloads the update while the user works on, shows the progress in the
     * status bar and schedules the install for the quit. Linux has nothing to download.
     */
    async function downloadAndScheduleUpdate(updateDetails) {
        if(IS_LINUX){
            return scheduleUpdate(updateDetails);
        }
        if(updateScheduled){
            return;
        }
        updateScheduled = true;
        cachedUpdateDetails = updateDetails;
        showOrHideUpdateIcon(); // creates the task
        if(!updateDetails.downloadURL){
            // the release has nothing for this platform
            _updateFailed(`no download for ${updateDetails.updatePlatform}`, !isAutoUpdateFlow);
            return;
        }
        updateTask.setMessage(Strings.UPDATE_DOWNLOADING);
        Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'download', Phoenix.platform);
        const result = await _runInstallerScript("electron-download-update.js", {
            downloadURL: updateDetails.downloadURL,
            installerDir: await _getInstallerDir(),
            runningAppPath: await _getRunningAppPath()
        }, line => {
            // "progress:<percent>:<total MB>"
            if(line.startsWith("progress:")){
                const [, percent, totalMB] = line.split(":");
                updateTask.setProgressPercent(Number(percent));
                updateTask.setMessage(StringUtils.format(Strings.UPDATE_DOWNLOAD_PROGRESS,
                    Math.floor(totalMB * percent / 100), totalMB));
            }
        });
        if(result.code !== 0 || !result.output.some(line => line.startsWith("InstallerPath,"))){
            _updateFailed(result.code === 2 ? `signature check: ${result.errors}` :
                `download exit ${result.code} ${result.errors}`, !isAutoUpdateFlow);
            return;
        }
        Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'downloaded', Phoenix.platform);
        return scheduleUpdate(updateDetails);
    }

    async function scheduleUpdate(updateDetails) {
        updateScheduled = true;
        updatePendingRestart = true;
        cachedUpdateDetails = updateDetails;
        // Store in shared state so other windows know update is scheduled
        await window.electronAPI.setUpdateScheduled(true);
        showOrHideUpdateIcon();
        Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'scheduled', Phoenix.platform);
        updateTask.setSucceeded();
        updateTask.setTitle(Strings.UPDATE_DONE);
        updateTask.setMessage(Strings.UPDATE_RESTART_INSTALL);
        NotificationUI.createToastFromTemplate(Strings.UPDATE_READY_RESTART_TITLE,
            `<div>${Strings.UPDATE_READY_RESTART_INSTALL_MESSAGE}</div>`, {
                toastStyle: NotificationUI.NOTIFICATION_STYLES_CSS_CLASS.SUCCESS,
                dismissOnClick: true
            });
        Phoenix.app.registerQuitTimeAppUpdateHandler(quitTimeAppUpdateHandler);
    }

    async function _updateWithConfirmDialog(isUpgradableLoc, updateDetails) {
        const buttons = _getButtons(isUpgradableLoc);
        let markdownHtml = marked.parse(updateDetails.releaseNotesMarkdown || "");
        Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'dialog', "shown"+Phoenix.platform);
        Dialogs.showModalDialog(DefaultDialogs.DIALOG_ID_INFO, Strings.UPDATE_AVAILABLE_TITLE, markdownHtml, buttons)
            .done(option=>{
                if(option === Dialogs.DIALOG_BTN_CANCEL){
                    Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'dialog', "cancel"+Phoenix.platform);
                    return;
                }
                if(!isUpgradableLoc) {
                    const downloadPage = brackets.config.homepage_url || "https://phcode.dev";
                    NativeApp.openURLInDefaultBrowser(downloadPage);
                    Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'dialog', "nonUpgradable"+Phoenix.platform);
                    return;
                }
                if(option === Dialogs.DIALOG_BTN_OK && !updateScheduled){
                    Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'dialog', "okUpdate"+Phoenix.platform);
                    downloadAndScheduleUpdate(updateDetails);
                }
            });
    }

    async function checkForUpdates(isAutoUpdate) {
        isAutoUpdateFlow = isAutoUpdate;
        showOrHideUpdateIcon();
        if(!navigator.onLine) {
            return;
        }
        if(updateTask){
            $("#status-tasks .btn-dropdown").click();
            return;
        }
        const overrideConfig = await SystemConfigOverride.getOverrides();
        if(overrideConfig.app_update_disabled === true){
            // an administrator has turned the updates of this machine off
            PreferencesManager.setViewState(KEY_UPDATE_AVAILABLE, false);
            showOrHideUpdateIcon();
            if(!isAutoUpdate){
                Dialogs.showInfoDialog(Strings.UPDATE_MANAGED_BY_ADMIN_TITLE,
                    Strings.UPDATE_DISABLED_BY_ADMIN_MESSAGE);
            }
            return;
        }
        const updateDetails = await getUpdateDetails();
        if(updateFailed) {
            if(!isAutoUpdate) {
                Dialogs.showInfoDialog(Strings.UPDATE_FAILED_TITLE, Strings.UPDATE_FAILED_MESSAGE);
            }
            return;
        }
        if(updatePendingRestart || updateDetails.updatePendingRestart){
            if(!isAutoUpdate){
                Dialogs.showInfoDialog(Strings.UPDATE_READY_RESTART_TITLE,
                    Strings.UPDATE_READY_RESTART_INSTALL_MESSAGE);
            }
            return;
        }
        if(!updateDetails.shouldUpdate){
            _cleanInstallerDirSilent();
            (!isAutoUpdate) && Dialogs.showInfoDialog(Strings.UPDATE_NOT_AVAILABLE_TITLE, Strings.UPDATE_UP_TO_DATE);
            return;
        }
        const autoUpdateEnabled = PreferencesManager.get(PREFS_AUTO_UPDATE);
        if(isAutoUpdate && !autoUpdateEnabled){
            return;
        }
        const isUpgradableLoc = await isUpgradableLocation();
        if(needsAdminToUpdate){
            // Installed for all users of the computer, and this user cannot get the administrator
            // rights that the installer needs. Do not nag: only say so when the user asks.
            PreferencesManager.setViewState(KEY_UPDATE_AVAILABLE, false);
            showOrHideUpdateIcon();
            if(!isAutoUpdate){
                Dialogs.showInfoDialog(Strings.UPDATE_MANAGED_BY_ADMIN_TITLE,
                    Strings.UPDATE_NEEDS_ADMIN_MESSAGE);
            }
            return;
        }
        if(!isUpgradableLoc || !isAutoUpdate) {
            _updateWithConfirmDialog(isUpgradableLoc, updateDetails);
        } else if(!updateScheduled) {
            Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'auto', "silent"+Phoenix.platform);
            PreferencesManager.setViewState(KEY_LAST_UPDATE_DESCRIPTION, {
                releaseNotesMarkdown: updateDetails.releaseNotesMarkdown,
                updateVersion: updateDetails.updateVersion
            });
            downloadAndScheduleUpdate(updateDetails);
        }
    }

    /**
     * The installer script that performs the actual linux upgrade. Unlike windows and mac, linux does
     * not download the build named in the update manifest- it pipes this script into bash and the
     * script decides what to install. So this url, not the manifest, is what an admin has to point
     * elsewhere to genuinely test an update on linux.
     * @returns {string}
     */
    function _getDefaultLinuxInstallerURL() {
        const stageValue = Phoenix.config.environment;
        console.log('Stage:', stageValue);
        if(stageValue === 'dev' || stageValue === 'stage'){
            return "https://updates.phcode.io/linux/installer-latest-experimental-build.sh";
        }
        return 'https://updates.phcode.io/linux/installer.sh';
    }

    /**
     * The installer script url for the linux upgrade, preferring an admin override.
     *
     * The url is taken as given. Whatever it points at is downloaded and piped into bash anyway,
     * so sanitising the url itself would buy nothing- anyone who can set it can just as easily
     * serve any script they like. What makes it trustworthy is that only an admin/root can create
     * the config file naming it, see utils/SystemConfigOverride.js. A url that does not work fails
     * loudly through the installer's exit code rather than silently installing something else.
     *
     * This sits on the update path, so it never throws: a problem reading the override config
     * falls back to the shipped default and the update proceeds as normal.
     * @returns {Promise<string>} always a usable url
     */
    async function _resolveLinuxInstallerURL() {
        try {
            const overrideConfig = await SystemConfigOverride.getOverrides();
            return overrideConfig.app_update_linux_installer_url || _getDefaultLinuxInstallerURL();
        } catch (e) {
            console.error("Error reading system config override, using the default installer", e);
            return _getDefaultLinuxInstallerURL();
        }
    }

    /**
     * Launches the Linux updater using spawnProcess with streaming output
     * @param {string} scriptUrl - installer script to pipe into bash
     * @param {function} onOutput - Callback for stdout/stderr lines
     * @returns {Promise} Resolves when update completes, rejects on error
     */
    function launchLinuxUpdater(scriptUrl, onOutput) {
        return new Promise((resolve, reject) => {
            console.log('Linux installer script:', scriptUrl);
            // Spawn the installer in an external terminal emulator so sudo /
            // interactive prompts work natively. The external terminal IS the
            // install UI — no internal dialog. Probes common terminals in
            // order; first hit wins.

            // Inner command run inside the spawned terminal: fetch installer
            // from $UPDATE_URL and pipe to bash, print exit code, pause so the
            // user can read output before close.
            const innerCmd = 'wget -qO- "$UPDATE_URL" | bash -s -- --upgrade; ec=$?; echo; echo "Installer exit code: $ec"; read -rp "Press Enter to close..."';

            // Use UPDATE_URL env var to avoid quoting the URL through multiple
            // shell layers. nohup/disown so terminals that don't daemonize
            // (xterm) still let the outer spawn return immediately.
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

            window.electronAppAPI.spawnProcess('/bin/bash', ['-c', launcherScript])
                .then(instanceId => {
                    window.electronAppAPI.onProcessStderr((id, line) => {
                        if (id === instanceId && onOutput) {
                            onOutput('stderr', line);
                        }
                    });
                    window.electronAppAPI.onProcessClose((id, data) => {
                        if (id === instanceId) {
                            if (data.code === 0) {
                                resolve();
                            } else {
                                reject(new Error(`Failed to launch installer terminal (exit ${data.code})`));
                            }
                        }
                    });
                    window.electronAppAPI.onProcessError((id, err) => {
                        if (id === instanceId) {
                            reject(new Error(`Terminal spawn error: ${err}`));
                        }
                    });
                })
                .catch(reject);
        });
    }

    /**
     * Windows: starts the downloaded setup exe, which installs after the app has closed.
     * `--updated` makes it show only its progress page.
     */
    async function launchWindowsInstaller() {
        const installMode = await _isWindowsAllUsersInstall() ? "/allusers" : "/currentuser";
        const result = await _runInstallerScript("electron-launch-windows-installer.js", {
            installerDir: await _getInstallerDir(),
            runningAppPath: await _getRunningAppPath(),
            installerArgs: ["--updated", installMode]
        });
        if(result.code !== 0){
            throw new Error(`Could not start the installer (exit ${result.code}) ${result.errors}`);
        }
    }

    /**
     * macOS: unpacks the downloaded app and puts it in place of the running one. This takes a
     * while, so a dialog is shown until it is done.
     */
    async function installMacUpdate() {
        const dialog = Dialogs.showModalDialog(DefaultDialogs.DIALOG_ID_INFO, Strings.UPDATE_INSTALLING,
            Strings.UPDATE_INSTALLING_MESSAGE,
            [{ className: "forced-hidden", id: Dialogs.DIALOG_BTN_OK, text: Strings.OK }], false);
        const result = await _runInstallerScript("electron-install-mac-update.js", {
            installerDir: await _getInstallerDir(),
            runningAppPath: await _getRunningAppPath()
        });
        dialog.close();
        if(result.code !== 0){
            throw new Error(`Could not install the update (exit ${result.code}) ${result.errors}`);
        }
    }

    async function quitTimeAppUpdateHandler() {
        if(!updateScheduled || updateFailed){
            return;
        }
        // Clear the scheduled flag in shared state
        await window.electronAPI.setUpdateScheduled(false);
        console.log("Installing the update at quit");
        try {
            if (brackets.platform === "win") {
                await launchWindowsInstaller();
            } else if (brackets.platform === "mac") {
                await installMacUpdate();
            } else {
                await launchLinuxUpdater(await _resolveLinuxInstallerURL());
            }
            Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'install', 'launched' + Phoenix.platform);
            // Success: the terminal is now the user's UI. Let the quit proceed.
        } catch (err) {
            console.error("Failed to install the update at quit:", err);
            logger.reportError(err, "Failed to install the update at quit time");
            Metrics.countEvent(Metrics.EVENT_TYPE.UPDATES, 'install', 'launchFailed' + Phoenix.platform);
            // Block the quit on a failure dialog. This both surfaces the error
            // to the user AND gives the async metrics/Bugsnag calls above time
            // to flush before the process exits.
            const errDetails = (err && err.message) ? err.message : String(err);
            await new Promise(resolve => {
                Dialogs.showModalDialog(
                    DefaultDialogs.DIALOG_ID_ERROR,
                    Strings.UPDATE_FAILED_TITLE,
                    `<p>${Strings.UPDATE_FAILED_VISIT_SITE_MESSAGE}</p>` +
                    `<pre style="background:#1e1e1e;color:#d4d4d4;padding:10px;border-radius:4px;` +
                    `font-family:Consolas,Monaco,monospace;font-size:11px;white-space:pre-wrap;` +
                    `word-wrap:break-word;margin-top:10px;">${errDetails}</pre>`,
                    [{ className: Dialogs.DIALOG_BTN_CLASS_PRIMARY, id: Dialogs.DIALOG_BTN_OK, text: Strings.OK }]
                ).done(() => {
                    NativeApp.openURLInDefaultBrowser(Phoenix.config.update_download_page)
                        .catch(console.error)
                        .finally(resolve);
                });
            });
        }
    }

    AppInit.appReady(async function () {
        if(!window.__ELECTRON__ || Phoenix.isTestWindow) {
            _unblockUpdaterGate();
            return;
        }
        // Warm the system override cache at boot. A window that only inherits an already scheduled
        // update never runs an update check, so without this its first read would happen at quit
        // time- when the node process may already be gone.
        SystemConfigOverride.getOverrides();
        // Check if another window already scheduled an update (multi-window state persistence)
        // This ensures the quit handler is registered in this window too
        try {
            const isUpdateScheduled = await window.electronAPI.getUpdateScheduled();
            if (isUpdateScheduled) {
                updateScheduled = true;
                updatePendingRestart = true;
                // Create task in success state (update ready, waiting for restart)
                updateTask = TaskManager.addNewTask(Strings.UPDATE_DONE, Strings.UPDATE_RESTART_INSTALL,
                    `<i class="fa-solid fa-cogs"></i>`, {
                        noSpinnerNotification: true,
                        onSelect: function () {
                            Dialogs.showInfoDialog(Strings.UPDATE_READY_RESTART_TITLE,
                                Strings.UPDATE_READY_RESTART_INSTALL_MESSAGE);
                        }
                    });
                updateTask.setSucceeded();
                Phoenix.app.registerQuitTimeAppUpdateHandler(quitTimeAppUpdateHandler);
                console.log("Update was scheduled in another window, registering quit handler");
            }
        } catch (e) {
            console.error("Error checking shared state for update state:", e);
        }
        $("#update-notification").click(()=>{
            checkForUpdates();
        });
        CommandManager.register(Strings.CMD_CHECK_FOR_UPDATE, Commands.HELP_CHECK_UPDATES, ()=>{
            checkForUpdates();
        }, { supportsDesignMode: true });
        CommandManager.register(Strings.CMD_AUTO_UPDATE, Commands.HELP_AUTO_UPDATE, ()=>{
            PreferencesManager.set(PREFS_AUTO_UPDATE, !PreferencesManager.get(PREFS_AUTO_UPDATE));
        }, { supportsDesignMode: true });
        const helpMenu = Menus.getMenu(Menus.AppMenuBar.HELP_MENU);
        helpMenu.addMenuItem(Commands.HELP_CHECK_UPDATES, "", Menus.AFTER, Commands.HELP_GET_INVOLVED);
        PreferencesManager.definePreference(PREFS_AUTO_UPDATE, "boolean", true, {
            description: Strings.DESCRIPTION_AUTO_UPDATE
        });
        showOrHideUpdateIcon();
        const lastUpdateDetails = PreferencesManager.getViewState(KEY_LAST_UPDATE_DESCRIPTION);
        if(lastUpdateDetails && (lastUpdateDetails.updateVersion === Phoenix.metadata.apiVersion)) {
            let markdownHtml = marked.parse(lastUpdateDetails.releaseNotesMarkdown || "");
            Dialogs.showInfoDialog(Strings.UPDATE_WHATS_NEW, markdownHtml)
                .done(_unblockUpdaterGate);
            PreferencesManager.setViewState(KEY_LAST_UPDATE_DESCRIPTION, null);
            PreferencesManager.setViewState(KEY_UPDATE_AVAILABLE, false);
            $("#update-notification").addClass("forced-hidden");
        } else {
            _unblockUpdaterGate();
        }
        // check for updates at boot
        let lastUpdateCheckTime = PreferencesManager.getViewState(KEY_LAST_UPDATE_CHECK_TIME);
        const currentTime = Date.now();
        const oneDayInMilliseconds = 24 * 60 * 60 * 1000;
        if(lastUpdateCheckTime && ((currentTime - lastUpdateCheckTime) < oneDayInMilliseconds)){
            console.log("Skipping update check: last update check was within one day");
            return;
        }
        PreferencesManager.setViewState(KEY_LAST_UPDATE_CHECK_TIME, currentTime);
        checkForUpdates(true);
    });
});
