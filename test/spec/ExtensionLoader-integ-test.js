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

/*global describe, it, expect, beforeEach, awaitsFor, beforeAll, afterAll, Phoenix, awaits, awaitsForDone*/

define(function (require, exports, module) {

    const DEBUG_LOAD_CURRENT_EXTENSION          = "debug.loadCurrentExtension",
        DEBUG_UNLOAD_CURRENT_EXTENSION        = "debug.unloadCurrentExtension";

    const SpecRunnerUtils     = require("spec/SpecRunnerUtils");
    const testPathSrc = SpecRunnerUtils.getTestPath("/spec/ExtensionLoader-test-files");
    const customProjectPath = Phoenix.VFS.getAppSupportDir() + "testExtensionLoad"; // this is a path that is
    // not part of the asset serve tauri dir in tauri.
    // should also work as a virtual serving location in normal browsers.

    describe("LegacyInteg:ExtensionLoader integration tests", function () {

        if(Phoenix.isTestWindowPlaywright && !Phoenix.browser.desktop.isChromeBased) {
            it("All tests requiring virtual server is disabled in playwright/firefox/safari", async function () {
                // we dont spawn virtual server in iframe playwright linux/safari as playwright linux/safari fails badly
                // we dont need virtual server for tests except for live preview and custom extension load tests,
                // which are disabled in playwright. We test in chrome atleast as chromium support is a baseline.
            });
            return;
        }

        let testWindow, CommandManager, Commands;

        beforeAll(async function () {
            testWindow = await SpecRunnerUtils.createTestWindowAndRun();
            CommandManager = testWindow.brackets.test.CommandManager;
            Commands = testWindow.brackets.test.Commands;
            await SpecRunnerUtils.deletePathAsync(customProjectPath, true);
            await SpecRunnerUtils.copy(testPathSrc, customProjectPath);
        }, 30000);

        beforeEach(async function () {
            CommandManager = testWindow.brackets.test.CommandManager;
            Commands = testWindow.brackets.test.Commands;
        }, 30000);

        afterAll(async function () {
            testWindow      = null;
            CommandManager = null;
            await SpecRunnerUtils.closeTestWindow();
            await SpecRunnerUtils.deletePathAsync(customProjectPath, true);
        }, 30000);


        it("should load and unload custom extension", async function () {
            const testExtensionPath = `${customProjectPath}/extension`;
            await SpecRunnerUtils.loadProjectInTestWindow(testExtensionPath);
            await awaits(3000);
            CommandManager.execute(DEBUG_LOAD_CURRENT_EXTENSION);
            await awaitsFor(function () { return testWindow.extensionLoaderTestExtensionLoaded; },
                "Waiting for extension loaded", 30000);
            if(Phoenix.isNativeApp) {
                await awaitsFor(function () { return testWindow && testWindow._testNodeExt; },
                    "Waiting for node extension api", 10000);
                await awaitsFor(function () {
                    return testWindow._testNodeExt();
                }, "Waiting for node extension api to be executed", 10000);
                const nodeOutput = await testWindow._testNodeExt();
                expect(nodeOutput).toBe("hello from node yo!");
            }
            await SpecRunnerUtils.waitForBracketsDoneLoading();
            await awaits(3000);

            CommandManager = testWindow.brackets.test.CommandManager;
            CommandManager.execute(DEBUG_UNLOAD_CURRENT_EXTENSION);
            await awaitsFor(function () { return testWindow && !testWindow.extensionLoaderTestExtensionLoaded; },
                "Waiting for extension loaded", 30000);
            await awaits(3000);
            await SpecRunnerUtils.waitForBracketsDoneLoading();
        }, 30000);

        /**
         * What the test window has when the custom theme did not show up, to tell apart a window that
         * did not reload, an extension that was not loaded and a theme that was loaded under another name.
         */
        const themeLoadLogs = [];

        /**
         * Keeps what the test window logs as errors and warnings. The window is reloaded to load the theme
         * and gets a new console with it, so this is called on every poll of the wait.
         */
        function _captureThemeLoadLogs() {
            const testConsole = testWindow && testWindow.console;
            if (!testConsole || testConsole._themeLoadCaptured) {
                return;
            }
            testConsole._themeLoadCaptured = true;
            ["error", "warn"].forEach(level => {
                const original = testConsole[level];
                testConsole[level] = function (...args) {
                    if (themeLoadLogs.length < 40) {
                        themeLoadLogs.push(`${level}: ${args.map(String).join(" ").slice(0, 300)}`);
                    }
                    return original.apply(testConsole, args);
                };
            });
        }

        async function _themeNotLoadedMessage() {
            const state = {};
            try {
                const test = testWindow && testWindow.brackets && testWindow.brackets.test;
                state.doneLoading = !!(test && test.doneLoading);
                state.themes = test && test.ThemeManager ?
                    test.ThemeManager.getAllThemes().map(theme => theme.name) : "no ThemeManager";
                state.project = test && test.ProjectManager && test.ProjectManager.getProjectRoot() ?
                    test.ProjectManager.getProjectRoot().fullPath : "no project";
                const devTempDir = Phoenix.VFS.getDevTempExtensionDir();
                state.devTempDir = devTempDir;
                state.copiedTheme = await new Promise(resolve => {
                    Phoenix.fs.readdir(`${devTempDir}/theme`, (err, versions) => {
                        if (err || !versions || !versions.length) {
                            resolve(err ? `not there: ${err.code || err}` : "empty");
                            return;
                        }
                        Phoenix.fs.readdir(`${devTempDir}/theme/${versions[0]}`, (err2, files) => {
                            resolve(`${versions.join(",")}: ${err2 ? (err2.code || err2) : files.join(",")}`);
                        });
                    });
                });
                // Whether the window is the one that was reloaded with the theme, and what the app got when it
                // asked for the copied files.
                state.href = testWindow.location.href;
                const copied = state.copiedTheme.split(":")[0];
                const baseURL = Phoenix.VFS.getVirtualServingURLForPath(`${devTempDir}/theme/${copied}`);
                state.baseURL = baseURL;
                state.served = await Promise.all(["package.json", "theme.css"].map(async name => {
                    try {
                        const response = await fetch(`${baseURL}/${name}`);
                        return `${name}: ${response.status}, ${(await response.text()).length} chars`;
                    } catch (e) {
                        return `${name}: ${e}`;
                    }
                }));
                const loader = test && test.ExtensionLoader;
                state.sourcePath = loader ?
                    loader.getSourcePathForExtension(`${devTempDir}/theme/${copied}/theme.css`) : "no ExtensionLoader";
                state.logs = themeLoadLogs;
            } catch (e) {
                state.error = String(e);
            }
            return "custom theme to be loaded. " + JSON.stringify(state);
        }

        it("should load a custom theme and live edit the theme", async function () {
            const testThemePath = `${customProjectPath}/theme`;
            const testThemeFilePath = `${customProjectPath}/theme/theme.css`;
            await SpecRunnerUtils.loadProjectInTestWindow(testThemePath);
            await awaits(3000);
            CommandManager.execute(DEBUG_LOAD_CURRENT_EXTENSION);

            // wait for the theme to be loaded
            await awaitsFor(function () {
                if(!testWindow){
                    return false;
                }
                _captureThemeLoadLogs();
                const ThemeManager = testWindow.brackets && testWindow.brackets.test && testWindow.brackets.test.ThemeManager;
                if(!ThemeManager){
                    return false;
                }
                let themes = ThemeManager.getAllThemes();
                for(let theme of themes){
                    if(theme.name === "da-theme"){
                        return true;
                    }
                }
                return false;
            }, _themeNotLoadedMessage, 30000);

            await awaitsFor(function () {
                if(!testWindow){
                    return false;
                }
                const element = testWindow.document.getElementById('sidebar');
                const style = testWindow.getComputedStyle(element);
                return style.backgroundColor === `rgb(100, 100, 0)`;
            }, "custom theme style to be applied", 10000);
            // Check if the theme style is applied
            await awaits(3000);
            await SpecRunnerUtils.waitForBracketsDoneLoading();

            // now live edit theme changes
            await SpecRunnerUtils.loadProjectInTestWindow(testThemePath);
            Commands = testWindow.brackets.test.Commands;
            CommandManager = testWindow.brackets.test.CommandManager;
            const EditorManager = testWindow.brackets.test.EditorManager;
            const promise = CommandManager.execute(Commands.CMD_ADD_TO_WORKINGSET_AND_OPEN, {fullPath: testThemeFilePath});
            await awaitsForDone(promise, "Open theme css into working set");
            await awaits(3000);
            const editor = EditorManager.getActiveEditor();
            editor.document.replaceRange("35", { line: 1, ch: 27 }, { line: 1, ch: 30 });
            await awaitsFor(function () {
                if(!testWindow){
                    return false;
                }
                const element = testWindow.document.getElementById('sidebar');
                const style = testWindow.getComputedStyle(element);
                return style.backgroundColor === `rgb(35, 100, 0)`;
            }, "Theme Live edit to be applied", 10000);
        }, 90000); // more than the waits inside add up to, so that a wait that times out can say what it saw
    });
});
