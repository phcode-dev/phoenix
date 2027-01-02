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

// jshint ignore: start
/*eslint no-console: 0*/
/*eslint strict: ["error", "global"]*/
/*global fs, path*/


/** Setup phoenix shell components
 *
 * This module should be functionally as light weight as possible with minimal deps as it is a shell component.
 * **/
import initVFS from "./init_vfs.js";
import ERR_CODES from "./errno.js";
import { LRUCache } from '../thirdparty/no-minify/lru-cache.js';
import * as Emmet from '../thirdparty/emmet.es.js';
import {initTrustRing} from "./trust_ring.js";

initTrustRing()
    .catch(console.error);
initVFS();

// We can only have a maximum of 30 windows that have access to tauri apis
// This limit is set in file `tauri.conf.json` in phoenix-desktop repo at json paths
// this limit is there due to our use of phtauri:// custom protocol.
// /tauri/security/dangerousRemoteDomainIpcAccess/0/windows and
// /tauri/security/dangerousRemoteDomainIpcAccess/1/windows
const MAX_ALLOWED_TAURI_WINDOWS = 30;
const CLI_ARGS_QUERY_PARAM = 'CLI_ARGS';
const CLI_CWD_QUERY_PARAM = 'CLI_CWD';
let _isProjectTabPromise = null;
let cliArgs, cliCWD, singleInstanceCLIHandler, closeHandlerCb;
const PHOENIX_WINDOW_PREFIX = 'phcode-';
const PHOENIX_EXTENSION_WINDOW_PREFIX = 'extn-';

async function _getTauriWindowLabel(prefix) {
    // cannot use tauri sync api here as it returns stale window list window.__TAURI__.window.getAll();
    const tauriWindowLabels = await window.__TAURI__.invoke('_get_window_labels');
    const windowLabels = {};
    for(let label of tauriWindowLabels) {
        if(label.startsWith(prefix)){
            windowLabels[label]=true;
        }
    }
    for(let i=1; i<=MAX_ALLOWED_TAURI_WINDOWS; i++){
        const windowLabel = `${prefix}${i}`;
        if(!windowLabels[windowLabel]){
            return windowLabel;
        }
    }
    throw new Error("Could not get a free window label to create tauri window");
}

/**
 * Opens a URL in a new Phoenix window. Works across all platforms (Tauri, Electron, browser).
 *
 * @param {string} url - The URL to open in the new window
 * @param {Object} [options] - Window configuration options
 * @param {string} [options.windowTitle] - Title for the window (defaults to label or URL)
 * @param {boolean} [options.fullscreen] - Whether to open in fullscreen mode
 * @param {boolean} [options.resizable=true] - Whether the window is resizable
 * @param {number} [options.height=900] - Window height in pixels
 * @param {number} [options.minHeight=600] - Minimum window height in pixels
 * @param {number} [options.width=1366] - Window width in pixels
 * @param {number} [options.minWidth=800] - Minimum window width in pixels
 * @param {boolean} [options.acceptFirstMouse=true] - (Tauri only) Accept first mouse click
 * @param {boolean} [options.preferTabs] - (Browser only) Prefer opening in a new tab
 * @param {string} [options._prefixPvt] - Internal: window label prefix
 * @returns {Promise<{label: string, isNativeWindow: boolean}>} Window object with `label` and `isNativeWindow` properties.
 *   - In Tauri/Electron: `{ label: string, isNativeWindow: true }` (Tauri returns WebviewWindow instance with these props)
 *   - In browser: Returns window.open() result with `isNativeWindow: false`
 */
async function openURLInPhoenixWindow(url, {
    windowTitle, fullscreen, resizable,
    height, minHeight, width, minWidth, acceptFirstMouse, preferTabs, _prefixPvt = PHOENIX_EXTENSION_WINDOW_PREFIX
} = {}){
    const defaultHeight = 900, defaultWidth = 1366;
    if(window.__TAURI__){
        const windowLabel = await _getTauriWindowLabel(_prefixPvt);
        const tauriWindow = new window.__TAURI__.window.WebviewWindow(windowLabel, {
            url,
            title: windowTitle || windowLabel || url,
            fullscreen,
            resizable: resizable === undefined ? true : resizable,
            height: height || defaultHeight,
            minHeight: minHeight || 600,
            width: width || defaultWidth,
            minWidth: minWidth || 800,
            acceptFirstMouse: acceptFirstMouse === undefined ? true : acceptFirstMouse,
            fileDropEnabled: false
        });
        tauriWindow.isNativeWindow = true;
        return tauriWindow;
    }
    if(window.__ELECTRON__){
        const label = await window.electronAPI.createPhoenixWindow(url, {
            windowTitle,
            fullscreen,
            resizable: resizable === undefined ? true : resizable,
            height: height || defaultHeight,
            minHeight: minHeight || 600,
            width: width || defaultWidth,
            minWidth: minWidth || 800,
            isExtension: _prefixPvt === PHOENIX_EXTENSION_WINDOW_PREFIX
        });
        return { label, isNativeWindow: true };
    }
    let features = 'toolbar=no,location=no, status=no, menubar=no, scrollbars=yes';
    features = `${features}, width=${width||defaultWidth}, height=${height||defaultHeight}`;
    if(resizable === undefined || resizable){
        features = features + ", resizable=yes";
    }
    if(preferTabs) {
        features = "";
    }
    const nativeWindow = window.open(url, '_blank', features);
    nativeWindow.isNativeWindow = false;
    return nativeWindow;
}

Phoenix.libs = {
    LRUCache,
    Emmet: {
        expand: Emmet.default,
        module: Emmet
    },
    hljs: window.hljs,
    iconv: fs.utils.iconv,
    picomatch: fs.utils.picomatch
};

// global API is only usable/stable after App init
Phoenix.globalAPI = {};

function _resolveRect(rectOrNodeOrSelector) {
    if (rectOrNodeOrSelector === undefined || rectOrNodeOrSelector === null) {
        return undefined; // full page capture
    }
    let element;
    // Case 1: jQuery selector string
    if (typeof rectOrNodeOrSelector === 'string') {
        const $el = $(rectOrNodeOrSelector);
        if ($el.length === 0) {
            throw new Error("No element found for selector: " +
                rectOrNodeOrSelector);
        }
        if ($el.length > 1) {
            throw new Error("Selector must match exactly one element, but matched " +
                $el.length + ": " + rectOrNodeOrSelector);
        }
        element = $el[0];
    } else if (rectOrNodeOrSelector instanceof HTMLElement) {
        // Case 2: DOM node (Element instance)
        element = rectOrNodeOrSelector;
    } else if (typeof rectOrNodeOrSelector === 'object') {
        // Case 3: Plain rect object {x, y, width, height}
        return rectOrNodeOrSelector; // pass through for validation in _capturePageBinary
    } else {
        throw new Error("Expected a rect object, DOM node, or jQuery selector string");
    }
    // Convert DOM element to rect via getBoundingClientRect().
    // getBoundingClientRect() returns CSS-pixel coordinates. The native capture APIs
    // need platform-specific coordinate spaces:
    //  - Windows Tauri (GDI): physical pixels → multiply by devicePixelRatio
    //  - macOS Tauri (WKSnapshot): view points = CSS px × zoom
    //  - Electron capturePage: CSS px × zoom (handles DPI internally)
    // On Windows Tauri we use devicePixelRatio directly because it is the browser
    // engine's single authoritative CSS-to-physical-pixel ratio, avoiding any
    // disagreement between the stored zoom factor and the OS DPI scale factor.
    const domRect = element.getBoundingClientRect();
    let scaleFactor;
    if (window.__TAURI__ && Phoenix.platform === "win") {
        scaleFactor = window.devicePixelRatio || 1;
    } else {
        scaleFactor = (window.PhStore && window.PhStore.getItem("desktopZoomScale")) || 1;
    }
    return {
        x: Math.round(domRect.x * scaleFactor),
        y: Math.round(domRect.y * scaleFactor),
        width: Math.round(domRect.width * scaleFactor),
        height: Math.round(domRect.height * scaleFactor)
    };
}

function _dataUrlToUint8Array(dataUrl) {
    const base64 = dataUrl.split(",")[1];
    const binaryString = atob(base64);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes;
}

function _cropDataUrlToRect(dataUrl, rect) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = function () {
            try {
                const dpr = window._origDevicePixelRatio || window.devicePixelRatio || 1;
                const canvas = document.createElement("canvas");
                const sx = Math.round(rect.x * dpr);
                const sy = Math.round(rect.y * dpr);
                const sw = Math.round(rect.width * dpr);
                const sh = Math.round(rect.height * dpr);
                canvas.width = sw;
                canvas.height = sh;
                const ctx = canvas.getContext("2d");
                ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
                canvas.toBlob(function (blob) {
                    if (!blob) {
                        reject(new Error("Failed to crop screenshot to blob"));
                        return;
                    }
                    const reader = new FileReader();
                    reader.onloadend = function () {
                        resolve(new Uint8Array(reader.result));
                    };
                    reader.onerror = function () {
                        reject(new Error("Failed to read cropped screenshot blob"));
                    };
                    reader.readAsArrayBuffer(blob);
                }, "image/png");
            } catch (e) {
                reject(e);
            }
        };
        img.onerror = function () {
            reject(new Error("Failed to load screenshot image for cropping"));
        };
        img.src = dataUrl;
    });
}

let _screenshotRequestId = 0;
function _requestExtensionScreenshot() {
    return new Promise((resolve, reject) => {
        const id = ++_screenshotRequestId;
        const TIMEOUT_MS = 30000;
        let timeoutHandle;
        function onMessage(event) {
            if (event.source !== window || !event.data ||
                event.data.type !== "phoenix_screenshot_response" || event.data.id !== id) {
                return;
            }
            window.removeEventListener("message", onMessage);
            clearTimeout(timeoutHandle);
            if (event.data.success) {
                resolve(event.data.dataUrl);
            } else {
                reject(new Error(event.data.error || "Screenshot capture failed"));
            }
        }
        window.addEventListener("message", onMessage);
        timeoutHandle = setTimeout(() => {
            window.removeEventListener("message", onMessage);
            reject(new Error("Screenshot capture timed out after 30 seconds"));
        }, TIMEOUT_MS);
        window.postMessage({ type: "phoenix_screenshot_request", id }, "*");
    });
}

async function _capturePageBinary(rectOrNodeOrSelector) {
    const rect = _resolveRect(rectOrNodeOrSelector);
    if (rect !== undefined) {
        if (rect.x === undefined || rect.y === undefined ||
            rect.width === undefined || rect.height === undefined) {
            throw new Error("rect must include all fields: x, y, width, height");
        }
        if (typeof rect.x !== 'number' || typeof rect.y !== 'number' ||
            typeof rect.width !== 'number' || typeof rect.height !== 'number') {
            throw new Error("rect fields x, y, width, height must be numbers");
        }
        if (rect.x < 0 || rect.y < 0 || rect.width < 0 || rect.height < 0) {
            throw new Error("rect fields x, y, width, height must be non-negative");
        }
        if (rect.width <= 0 || rect.height <= 0) {
            throw new Error("rect width and height must be greater than 0");
        }
        let boundsScale;
        if (window.__TAURI__ && Phoenix.platform === "win") {
            boundsScale = window.devicePixelRatio || 1;
        } else {
            boundsScale = (window.PhStore && window.PhStore.getItem("desktopZoomScale")) || 1;
        }
        const maxWidth = Math.ceil(window.innerWidth * boundsScale);
        const maxHeight = Math.ceil(window.innerHeight * boundsScale);
        if (rect.x >= maxWidth || rect.y >= maxHeight) {
            throw new Error("rect origin leaves no capturable area");
        }

        rect.width = Math.min(rect.width, maxWidth - rect.x);
        rect.height = Math.min(rect.height, maxHeight - rect.y);
    }
    if (window.__TAURI__) {
        const bytes = await window.__TAURI__.invoke('capture_page', { rect });
        return new Uint8Array(bytes);
    }
    if (window.__ELECTRON__) {
        return window.electronAPI.capturePage(rect);
    }
    if (window._phoenixScreenshotExtensionAvailable) {
        const dataUrl = await _requestExtensionScreenshot();
        return rect ? _cropDataUrlToRect(dataUrl, rect) : _dataUrlToUint8Array(dataUrl);
    }
    throw new Error("Screenshot capture is not supported in browsers. Install the Phoenix Code" +
        " Screenshot extension for Chrome: load it as an unpacked extension from" +
        " phoenix-builder-mcp/chrome_extension/ in chrome://extensions with Developer mode enabled.");
}

Phoenix.app = {
    getNodeState: function (cbfn){
        cbfn(new Error('Node cannot be run in phoenix browser mode'));
    },
    getProcessID: function () {
        if(!Phoenix.isNativeApp){
            throw new Error("getProcessID is not supported in browsers");
        }
        if(window.__TAURI__){
            return window.__TAURI__.invoke("get_process_id");
        }
        if(window.__ELECTRON__){
            return window.electronAPI.getProcessId();
        }
    },
    toggleDevtools: async function () {
        if(!Phoenix.isNativeApp){
            throw new Error("toggle_devtools is not supported in browsers");
        }
        if(window.__TAURI__){
            return window.__TAURI__.invoke("toggle_devtools", {});
        }
        if(window.__ELECTRON__){
            return window.electronAPI.toggleDevTools();
        }
    },
    onCloseWindowRequested: function (_closeHandlerCb) {
        if(typeof _closeHandlerCb !== 'function'){
            throw new Error("onCloseWindowRequested callback must be a function!");
        }
        if(closeHandlerCb){
            throw new Error("onCloseWindowRequested can only be registered once!");
        }
        closeHandlerCb = _closeHandlerCb;
        if(window.__TAURI__){
            window.__TAURI__.window.appWindow.onCloseRequested((event)=>{
                const shouldClose = closeHandlerCb();
                if(!shouldClose){
                    event.preventDefault();
                }
            });
        } else if(window.__ELECTRON__){
            window.electronAPI.registerCloseHandler();
            window.electronAPI.onCloseRequested(()=>{
                const shouldClose = closeHandlerCb();
                if(shouldClose){
                    window.electronAPI.allowClose();
                }
            });
        }
    },
    closeWindow: async function (forceClose) {
        if(!Phoenix.isNativeApp){
            throw new Error("closeWindow is not supported in browsers");
        }
        let instanceCount = 0;
        let extensionWindowCount = 0;
        try{
            instanceCount = await Phoenix.app.getPhoenixInstanceCount();
            let allWindowLabels;
            if(window.__TAURI__){
                allWindowLabels = await window.__TAURI__.invoke('_get_window_labels');
            } else if(window.__ELECTRON__){
                allWindowLabels = await window.electronAPI.getWindowLabels();
            }
            for(let windowLabel of allWindowLabels){
                if(windowLabel && windowLabel.startsWith(PHOENIX_EXTENSION_WINDOW_PREFIX)) {
                    extensionWindowCount ++;
                }
            }
        } catch (e) {
            console.error("Ignoring Error while Phoenix.app.closeWindow: ", e);
        }
        if(instanceCount === 1 && !extensionWindowCount) {
            // we are the only window, so use process quit as in some os, hidden tauri windows will prevent app quit.
            if(window.__TAURI__){
                window.__TAURI__.process.exit(0);
            } else if(window.__ELECTRON__){
                window.electronAPI.quitApp(0);
            }
            return;
        }
        if(window.__TAURI__){
            window.__TAURI__.window.getCurrent().close();
        } else if(window.__ELECTRON__){
            window.electronAPI.closeWindow();
        }
    },
    focusWindow: function () {
        if(!Phoenix.isNativeApp){
            return Promise.reject(new Error("focusWindow is not supported in browsers"));
        }
        if(window.__TAURI__){
            window.__TAURI__.window.getCurrent().setAlwaysOnTop(true);
            window.__TAURI__.window.getCurrent().setFocus();
            window.__TAURI__.window.getCurrent().setAlwaysOnTop(false);
        } else if(window.__ELECTRON__){
            return window.electronAPI.focusWindow();
        }
    },
    /**
     * Closes a window by its label. Returns true if window was found and closed, false otherwise.
     * @param {string} label - The window label to close
     * @return {Promise<boolean>}
     */
    closeWindowByLabel: async function (label) {
        if(!Phoenix.isNativeApp){
            throw new Error("closeWindowByLabel is not supported in browsers");
        }
        if(window.__TAURI__){
            const win = window.__TAURI__.window.WebviewWindow.getByLabel(label);
            if(win){
                await win.close();
                return true;
            }
            return false;
        } else if(window.__ELECTRON__){
            return window.electronAPI.closeWindowByLabel(label);
        }
        return false;
    },
    /**
     * Gets the commandline argument in desktop builds and null in browser builds.
     * Will always return CLI of the current process only.
     * @return {Promise<{cwd:string,args:string[]}|null>}
     */
    getCommandLineArgs: async function () {
        if(!Phoenix.isNativeApp){
            return null;
        }
        const phoenixURL = new URL(location.href);
        const cliQueryParam = phoenixURL.searchParams.get(CLI_ARGS_QUERY_PARAM);
        // the cli passed in through the url takes highest precedence as we have a single tauri instance,
        // new windows will be spawned with the cli query param url. Eg. (File>new window, or double clicking
        // phoenix icon or launching phoenix with cli args) while another phoenix window is open.
        // So only the first window to open will have the original cli query param, every other window will have
        // it override with query params.
        if(cliQueryParam){
            cliArgs = JSON.parse(decodeURIComponent(cliQueryParam));
        }
        const cliCWDQueryParam = phoenixURL.searchParams.get(CLI_CWD_QUERY_PARAM);
        if(cliCWDQueryParam){
            cliCWD = JSON.parse(decodeURIComponent(cliCWDQueryParam));
        }
        if(cliArgs){
            return {
                cwd: cliCWD,
                args: cliArgs
            };
        }
        cliArgs = null;
        if(window.__TAURI__){
            cliCWD = await window.__TAURI__.invoke("get_current_working_dir");
            cliArgs = await window.__TAURI__.invoke('_get_commandline_args');
        } else if(window.__ELECTRON__){
            cliCWD = await window.electronAPI.getCwd();
            cliArgs = await window.electronAppAPI.getCliArgs();
        }
        return {
            cwd: cliCWD,
            args: cliArgs
        };
    },
    /**
     * Only a single instance of the app will be present at any time. When another instacne is opened from either cli or
     * double clicking a file in file explorer in os, the handler will be called with the command line args with the
     * file that was double-clicked (or folder using open with) in os file explorer/cli.
     * @param {function([string]cliArgs, cwd)} handlerFn - the handler function will receive two args on callback, the cliArgs
     *  of the other phoenix process that was invoked to open the file and its current working dir. cwd may be null
     *  A third arg is true if the shell chose this instance to act on the request (desktop app with project tabs).
     * @return {*}
     */
    setSingleInstanceCLIArgsHandler: function (handlerFn) {
        if(singleInstanceCLIHandler){
            throw new Error("A single instance handler is already registered!");
        }
        if(handlerFn){
            singleInstanceCLIHandler = handlerFn;
        }
        if(window.__TAURI__){
            window.__TAURI__.event.listen("single-instance", ({payload})=> {
                handlerFn(payload.args, payload.cwd);
            });
            window.__TAURI__.event.listen("scheme-request-received", (receivedEvent)=> {
                // this is for mac-os open with processing from finder.
                console.log("Macos received Event from OS:", receivedEvent);
                const fileURL = receivedEvent.payload;
                const fileURLArray = receivedEvent.payload.fileURLArray;
                window.__TAURI__.tauri.invoke("get_mac_deep_link_requests");// this will clear the cached queue in shell
                const eventToUse = ["macOSEvent"];
                if(typeof fileURL === 'string'){
                    eventToUse.push(decodeURIComponent(fileURL.replace("file://", "")));
                } else if(fileURLArray){
                    for(let fileUrlEntry of fileURLArray){
                        eventToUse.push(decodeURIComponent(fileUrlEntry.replace("file://", "")));
                    }
                }
                handlerFn(eventToUse, "");
            });
            window.__TAURI__.tauri.invoke("get_mac_deep_link_requests").then(filesURLList=>{
                if(!filesURLList.length){
                    return;
                }
                // this is special handling for open with to work from mac finder. Mac will raise and event which will
                // be buffered in the shell till the app reads the opened file list. Once read, the file list will be
                // emptied in shell and no other instances will get the data, so we have to process it here.
                Phoenix.app.isPrimaryDesktopPhoenixWindow().then(isPrimary=>{
                    if(isPrimary){
                        const eventToUse = ["macOSEvent"];
                        for(let fileUrlEntry of filesURLList){
                            eventToUse.push(decodeURIComponent(fileUrlEntry.replace("file://", "")));
                        }
                        handlerFn(eventToUse, "");
                        return;
                    }
                    window.__TAURI__.event.emit('scheme-request-received', {fileURLArray: filesURLList});
                }).catch(err => {
                    console.error("Error handling files opened from the macOS finder", err);
                });
            });
        } else if(window.__ELECTRON__){
            // Listen for single instance event from main process
            // payload.targeted: with project tabs the shell sends the event to one instance only, the one that
            // should act on it, which may not be the primary one.
            window.electronAPI.onSingleInstance((payload) => {
                handlerFn(payload.args, payload.cwd, !!payload.targeted);
            });
            // macOS deep linking (scheme-request-received, get_mac_deep_link_requests) not implemented for Electron yet
            // Implement macOS open-with handling when needed. we dont have a electron edge now in mac/windows.
        }
    },
    clipboardReadText: function () {
        if(window.__TAURI__){
            return window.__TAURI__.clipboard.readText();
        }
        if(window.__ELECTRON__){
            return window.electronAPI.clipboardReadText();
        }
        if(window.navigator && window.navigator.clipboard){
            return window.navigator.clipboard.readText();
        }
        return Promise.reject(new Error("clipboardReadText: Not supported."));
    },
    clipboardReadFiles: function () {
        return new Promise((resolve, reject)=>{
            let filesPromise;
            if(window.__TAURI__){
                filesPromise = window.__TAURI__.tauri.invoke('_get_clipboard_files');
            } else if(window.__ELECTRON__){
                filesPromise = window.electronAPI.clipboardReadFiles();
            } else {
                resolve();
                return;
            }
            filesPromise.then(files =>{
                if(!files){
                    resolve(files);
                    return;
                }
                const vfsPaths = [];
                for(let platformPath of files) {
                    vfsPaths.push(Phoenix.VFS.getTauriVirtualPath(platformPath));
                }
                resolve(vfsPaths);
            }).catch(reject);
        });
    },
    copyToClipboard: function (textToCopy) {
        if(window.__TAURI__){
            return window.__TAURI__.clipboard.writeText(textToCopy);
        }
        if(window.__ELECTRON__){
            return window.electronAPI.clipboardWriteText(textToCopy);
        }
        if(window.navigator && window.navigator.clipboard){
            return window.navigator.clipboard.writeText(textToCopy);
        }
        const textArea = document.createElement("textarea");
        textArea.value = textToCopy;
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand("copy");
        document.body.removeChild(textArea);
        return Promise.resolve();
    },
    isFullscreen: function () {
        if(!Phoenix.isNativeApp) {
            // use browser full screen api in browsers.
            return Promise.resolve(!!document.fullscreenElement);
        }
        if(window.__TAURI__){
            return window.__TAURI__.window.appWindow.isFullscreen();
        }
        if(window.__ELECTRON__){
            return window.electronAPI.isFullscreen();
        }
    },
    setFullscreen: function (enable) {
        if(!Phoenix.isNativeApp) {
            // use browser full screen api in browsers.
            if (enable) {
                return document.documentElement.requestFullscreen();
            } else if (document.exitFullscreen) {
                return document.exitFullscreen();
            } else {
                return Promise.resolve();
            }
        }
        if(window.__TAURI__){
            return window.__TAURI__.window.appWindow.setFullscreen(enable);
        }
        if(window.__ELECTRON__){
            return window.electronAPI.setFullscreen(enable);
        }
    },
    getDisplayLocation: function (fullVFSPath) {
        // reruns a user-friendly location that can be shown to the user to make some sense of the virtual file path.
        // The returned path may not be an actual path if it is not resolvable to a platform path, but a text indicating
        // its location. Eg: "Stored in Your Browser"
        if (fullVFSPath.startsWith(Phoenix.VFS.getTauriDir())) {
            return Phoenix.fs.getTauriPlatformPath(fullVFSPath);
        }
        if (fullVFSPath.startsWith(Phoenix.VFS.getMountDir())) {
            return fullVFSPath.replace(Phoenix.VFS.getMountDir(), "");
        }
        return `${path.basename(fullVFSPath)} - ${window.Strings.STORED_IN_YOUR_BROWSER}`;
    },
    getDisplayPath: function (fullOrRelativeVFSPath) {
        if(!fullOrRelativeVFSPath){
            return "";
        }
        // reruns a path that can be shown to the user to make some sense of the virtual file path.
        // The returned path is platform path for tauri,
        // a relative path of the form (folder/file.txt) starting with opened folder name for fs access- /mnt/paths
        // or virtual path if we cant figure out a tauri/fs access path
        if (fullOrRelativeVFSPath.startsWith(Phoenix.VFS.getTauriDir())) {
            return Phoenix.fs.getTauriPlatformPath(fullOrRelativeVFSPath);
        }
        if (fullOrRelativeVFSPath.startsWith(Phoenix.VFS.getMountDir())) {
            return fullOrRelativeVFSPath.replace(Phoenix.VFS.getMountDir(), "");
        }
        return fullOrRelativeVFSPath;
    },
    canMoveToTrash: function(fullVFSPath) {
        if(!Phoenix.isNativeApp || !fullVFSPath || !fullVFSPath.startsWith(Phoenix.VFS.getTauriDir())){
            // only tauri paths can be moved to trash
            return false;
        }
        return true;
    },
    moveToTrash: async function(fullVFSPath) {
        if(!Phoenix.isNativeApp){
            throw new Error("moveToTrash is not supported in browsers");
        }
        if(!fullVFSPath){
            throw new Error("Please specify a path to move to trash");
        }
        if(!fullVFSPath.startsWith(Phoenix.VFS.getTauriDir())) {
            throw new Error("moveToTrash only works with native paths, but got: "+ fullVFSPath);
        }
        const platformPath = Phoenix.fs.getTauriPlatformPath(fullVFSPath);
        if(window.__TAURI__){
            return window.__TAURI__.invoke('move_to_trash', { deletePath: platformPath });
        }
        if(window.__ELECTRON__){
            return window.electronAPI.moveToTrash(platformPath);
        }
    },
    setWindowTitle: async function (title) {
        window.document.title = title;
        if(window.__TAURI__) {
            await window.__TAURI__.window.appWindow.setTitle(title);
        } else if(window.__ELECTRON__) {
            await window.electronAPI.setWindowTitle(title);
        }
    },
    getWindowTitle: async function () {
        if(window.__TAURI__) {
            return window.__TAURI__.window.appWindow.title();
        }
        if(window.__ELECTRON__) {
            return window.electronAPI.getWindowTitle();
        }
        return window.document.title;
    },
    openPathInFileBrowser: function (fullVFSPath){
        return new Promise((resolve, reject)=>{
            if(!Phoenix.isNativeApp ||
                !fullVFSPath.startsWith(Phoenix.VFS.getTauriDir())) {
                reject("openPathInFileBrowser is only currently supported in Native builds for native paths!");
                return;
            }
            if(fullVFSPath.toLowerCase().startsWith("http://")
                || fullVFSPath.toLowerCase().startsWith("https://")
                || fullVFSPath.toLowerCase().startsWith("file://")) {
                reject("Please use openURLInDefaultBrowser API to open URLs");
                return;
            }
            const platformPath = Phoenix.fs.getTauriPlatformPath(fullVFSPath);
            if(window.__TAURI__){
                window.__TAURI__.tauri
                    .invoke('show_in_folder', {path: platformPath})
                    .then(resolve)
                    .catch(reject);
            } else if(window.__ELECTRON__){
                window.electronAPI.showInFolder(platformPath);
                resolve();
            }
        });
    },
    openURLInDefaultBrowser: function (url, tabIdentifier='_blank'){
        return new Promise((resolve, reject)=>{
            if(!Phoenix.isNativeApp) {
                resolve(window.open(url, tabIdentifier, 'noopener,noreferrer'));
                return;
            }
            if( !(url.toLowerCase().startsWith("http://") || url.toLowerCase().startsWith("https://")) ) {
                reject("openURLInDefaultBrowser: URL should be http or https, but was " + url);
                return;
            }
            if(window.__TAURI__){
                window.__TAURI__.shell.open(url)
                    .then(resolve)
                    .catch(reject);
            } else if(window.__ELECTRON__){
                window.electronAPI.openExternal(url)
                    .then(resolve)
                    .catch(reject);
            }
        });
    },
    /**
     * In a multi window setup in desktop, we operate in tauri single window mode. So there may be multiple windows
     * for different phoenix editors, but only a single tauri process. One of them is a leader who gets to do special
     * duties like opening a `new window` instance/ anything that needs a single responsibility. Note that the leader
     * will cycle though as new windows comes and goes. Usually the leader is a phoenix window with the lowest
     * tauri window label.
     * @return {Promise<boolean>}
     */
    isPrimaryDesktopPhoenixWindow: async function () {
        if(!Phoenix.isNativeApp) {
            // there is no primary window concept in browsers. all are primary for now.
            console.error("isPrimaryDesktopPhoenixWindow is not supported in browsers!");
            return true;
        }
        let currentWindowLabel, allWindowLabels;
        if(window.__TAURI__){
            currentWindowLabel = window.__TAURI__.window.getCurrent().label;
            allWindowLabels = await window.__TAURI__.invoke('_get_window_labels');
        } else if(window.__ELECTRON__){
            currentWindowLabel = await window.electronAPI.getCurrentWindowLabel();
            allWindowLabels = await window.electronAPI.getWindowLabels();
        }
        if(currentWindowLabel === 'main'){
            // main window if there will be the primary
            return true;
        }
        if(allWindowLabels.includes('main')){
            // we are not main and there is a main window
            return false;
        }
        // the main window has been closed and some other window is the primary now.
        // the one with the lowest label is primary
        for(let windowLabel of allWindowLabels){
            if(windowLabel && windowLabel.startsWith(PHOENIX_WINDOW_PREFIX) &&
                currentWindowLabel !== windowLabel && currentWindowLabel > windowLabel) {
                return false;
            }
        }
        return true;
    },
    /**
     * Gets the number of phoenix windows open.
     * @return {Promise<number>}
     */
    getPhoenixInstanceCount: async function () {
        if(!Phoenix.isNativeApp) {
            // there is no primary window concept in browsers. all are primary for now.
            console.error("getPhoenixInstanceCount is not supported in browsers!");
            return 1;
        }
        let windowCount = 0;
        let allWindowLabels;
        if(window.__TAURI__){
            allWindowLabels = await window.__TAURI__.invoke('_get_window_labels');
        } else if(window.__ELECTRON__){
            allWindowLabels = await window.electronAPI.getWindowLabels();
        }
        for(let windowLabel of allWindowLabels){
            if(windowLabel && (windowLabel.startsWith(PHOENIX_WINDOW_PREFIX) || windowLabel === 'main')) {
                windowCount ++;
            }
        }
        return windowCount;
    },
    /**
     * Returns the operating system CPU architecture for which the app was compiled. Possible values are
     * 'x86', 'x86_64', 'arm', 'aarch64', 'arm64', 'ia32', 'x64', etc.
     * @return {Promise<string>}
     */
    getPlatformArch: async function () {
        if(!Phoenix.isNativeApp) {
            console.error("getPlatformArch is not supported in browsers!");
            return null;
        }
        if(window.__TAURI__){
            return window.__TAURI__.os.arch();
        }
        if(window.__ELECTRON__){
            return window.electronAPI.getPlatformArch();
        }
    },
    openNewPhoenixEditorWindow: async function (preferredWidth, preferredHeight, _cliArgsArray, _cwd) {
        const phoenixURL = new URL(location.href);
        if(_cliArgsArray){
            const cliVal = encodeURIComponent(JSON.stringify(_cliArgsArray));
            phoenixURL.searchParams.set(CLI_ARGS_QUERY_PARAM, cliVal);
        } else {
            phoenixURL.searchParams.delete(CLI_ARGS_QUERY_PARAM);
        }
        if(_cwd){
            const cliVal = encodeURIComponent(JSON.stringify(_cwd));
            phoenixURL.searchParams.set(CLI_CWD_QUERY_PARAM, cliVal);
        } else {
            phoenixURL.searchParams.delete(CLI_CWD_QUERY_PARAM);
        }
        await openURLInPhoenixWindow(phoenixURL.href, {
            width: preferredWidth,
            height: preferredHeight,
            preferTabs: true,
            _prefixPvt: PHOENIX_WINDOW_PREFIX
        });
    },
    openURLInPhoenixWindow: openURLInPhoenixWindow,
    /**
     * Project tabs (desktop app, Electron shell): a project window holds several Phoenix instances, each in
     * its own tab. Resolves to true if this Phoenix instance is such a tab.
     * @return {Promise<boolean>}
     */
    isProjectTab: function () {
        if(!window.__ELECTRON__ || !window.electronAPI.isProjectTab){
            return Promise.resolve(false);
        }
        if(!_isProjectTabPromise){
            _isProjectTabPromise = window.electronAPI.isProjectTab().catch(err => {
                console.error("Error checking if this window is a project tab", err);
                return false;
            });
        }
        return _isProjectTabPromise;
    },
    /**
     * Tells the shell which project this instance has open. The shell shows the name on the project tab and
     * uses the path to open a project in one tab only. Does nothing if this instance is not a project tab.
     * @param {string} projectVFSPath full path of the project root
     * @param {string} projectName
     * @param {string} [defaultProjectVFSPath] full path of the default project, which the + button of the tab
     * strip opens in a new tab
     */
    setProjectTabInfo: async function (projectVFSPath, projectName, defaultProjectVFSPath) {
        if(!(await Phoenix.app.isProjectTab())){
            return;
        }
        let projectPath = "";
        try{
            projectPath = Phoenix.fs.getTauriPlatformPath(projectVFSPath) || "";
        } catch (e) {
            // not a path on disk, Eg. a project in the browser file system. The tab still shows the name.
        }
        let defaultProjectPath = "";
        try{
            defaultProjectPath = defaultProjectVFSPath ? Phoenix.fs.getTauriPlatformPath(defaultProjectVFSPath) : "";
        } catch (e) {
            // not a path on disk
        }
        return window.electronAPI.setTabInfo({projectPath, projectName: projectName || "", defaultProjectPath});
    },
    /**
     * Tells the shell if this instance has unsaved changes. A project window that is closed asks its tabs with
     * unsaved changes first. Does nothing if this instance is not a project tab.
     * @param {boolean} hasUnsavedChanges
     */
    setProjectTabUnsavedChanges: async function (hasUnsavedChanges) {
        if(!(await Phoenix.app.isProjectTab())){
            return;
        }
        return window.electronAPI.setTabInfo({hasUnsavedChanges: !!hasUnsavedChanges});
    },
    /**
     * Tells the shell what the AI of this instance is doing, which it shows as a ring on the project tab.
     * Does nothing if this instance is not a project tab.
     * @param {string} aiStatus what it does now: "working", "waiting" (it needs an answer of the user) or ""
     * @param {string} [aiResult] "done" or "error" when a turn just ended. The shell shows it until the tab
     *     is looked at.
     */
    setProjectTabAIStatus: async function (aiStatus, aiResult) {
        if(!(await Phoenix.app.isProjectTab())){
            return;
        }
        const info = {aiStatus: aiStatus || ""};
        if(aiResult){
            info.aiResult = aiResult;
        }
        return window.electronAPI.setTabInfo(info);
    },
    /**
     * Gives the shell its user visible text (tab strip tooltips, tab menus, tab limit dialogs) in the language
     * of this instance. The shell saves it and starts with it the next time; it shows English for what it was
     * never given. Does nothing if this instance is not a project tab.
     * @param {Object<string, string>} strings shell string key -> translated text
     * @param {string} locale the language of the text, Eg. "de"
     */
    setProjectTabStrings: async function (strings, locale) {
        if(!(await Phoenix.app.isProjectTab())){
            return;
        }
        return window.electronAPI.setTabInfo({strings, locale});
    },
    /**
     * Tells the shell if it should open the windows and project tabs of this run again at the next start. The
     * shell keeps the setting, as it decides at start before any instance runs. Does nothing if this instance
     * is not a project tab.
     * @param {boolean} reopen
     */
    setProjectTabReopenSetting: async function (reopen) {
        if(!(await Phoenix.app.isProjectTab())){
            return;
        }
        return window.electronAPI.setTabInfo({reopenLastTabsAndWindows: !!reopen});
    },
    /**
     * Opens a project folder in a new project tab of this window, or shows the tab that already has it.
     * @param {string} projectVFSPath full path of the project root
     * @return {Promise<string|null>} the label of the Phoenix instance in that tab, or null if this instance
     * is not a project tab or the tab could not be opened (Eg. the tab limit is reached).
     */
    openProjectInTab: async function (projectVFSPath) {
        if(!(await Phoenix.app.isProjectTab())){
            return null;
        }
        return window.electronAPI.openProjectTab(Phoenix.fs.getTauriPlatformPath(projectVFSPath));
    },
    /**
     * @param {string} projectVFSPath full path of the project root
     * @return {Promise<boolean>} true if another project tab, in any window, has this project open. Always
     * false if this instance is not a project tab.
     */
    isProjectOpenInOtherTab: async function (projectVFSPath) {
        if(!(await Phoenix.app.isProjectTab())){
            return false;
        }
        return !!(await window.electronAPI.findOtherProjectTab(Phoenix.fs.getTauriPlatformPath(projectVFSPath)));
    },
    /**
     * Shows the other project tab that has this project open, if there is one. Never opens a tab.
     * @param {string} projectVFSPath full path of the project root
     * @return {Promise<boolean>} true if a tab was shown
     */
    showProjectTab: async function (projectVFSPath) {
        if(!(await Phoenix.app.isProjectTab())){
            return false;
        }
        return !!(await window.electronAPI.findOtherProjectTab(Phoenix.fs.getTauriPlatformPath(projectVFSPath),
            {show: true}));
    },
    /**
     * Opens a project folder in a new project window, or shows the tab that already has it.
     * @param {string} projectVFSPath full path of the project root
     * @param {Object} [options]
     * @param {boolean} [options.allowDuplicate] open the window even if a tab already has the project open
     * @return {Promise<string|null>} the label of the Phoenix instance in that tab, or null if this instance
     * is not a project tab or the window could not be opened (Eg. the tab limit is reached).
     */
    openProjectInNewWindow: async function (projectVFSPath, options) {
        if(!(await Phoenix.app.isProjectTab())){
            return null;
        }
        return window.electronAPI.openProjectWindow(Phoenix.fs.getTauriPlatformPath(projectVFSPath), {
            allowDuplicate: !!(options && options.allowDuplicate)
        });
    },
    /**
     * Opens a new project tab with the default project in this window, as the + button of the tab strip.
     * Does nothing if this instance is not a project tab.
     */
    newProjectTab: async function () {
        if(!(await Phoenix.app.isProjectTab())){
            return null;
        }
        return window.electronAPI.newProjectTab();
    },
    /**
     * Shows another project tab of this window. Does nothing if this instance is not a project tab.
     * @param {string|number} which "next", "previous" (both wrap around) or the position of the tab in the
     * tab strip, counted from 0.
     */
    activateProjectTab: async function (which) {
        if(!(await Phoenix.app.isProjectTab())){
            return;
        }
        return window.electronAPI.activateProjectTab(which);
    },
    /**
     * To be called when the window was asked to close (see onCloseWindowRequested) and the user cancelled,
     * Eg. in the unsaved changes prompt. A project window that was closing stops closing its other tabs.
     */
    cancelCloseWindow: function () {
        if(window.__ELECTRON__ && window.electronAPI.cancelClose){
            window.electronAPI.cancelClose().catch(err => {
                console.error("Error cancelling the window close", err);
            });
        }
    },
    zoomWebView: function (scaleFactor = 1) {
        if(!Phoenix.isNativeApp){
            throw new Error("zoomWebView is not supported in browsers");
        }
        if(scaleFactor < .1 || scaleFactor > 2) {
            throw new Error("zoomWebView scale factor should be between .1 and 2");
        }
        // On macOS + Tauri, native webview zoom does not update
        // window.devicePixelRatio, causing canvas-based renderers
        // (e.g. xterm.js WebGL) to render at the wrong resolution.
        // Override the getter so it reflects the effective DPR.
        // Limited to macOS Tauri — Electron and other platforms
        // handle DPR correctly or conflict with this override.
        if(window.__TAURI__ && Phoenix.platform === "mac") {
            if(window._origDevicePixelRatio === undefined) {
                window._origDevicePixelRatio = window.devicePixelRatio;
            }
            Object.defineProperty(window, 'devicePixelRatio', {
                get() { return window._origDevicePixelRatio * scaleFactor; },
                configurable: true
            });
        }
        if(window.__TAURI__) {
            return window.__TAURI__.tauri.invoke("zoom_window", {scaleFactor: scaleFactor});
        }
        if(window.__ELECTRON__) {
            return window.electronAPI.zoomWindow(scaleFactor);
        }
    },
    getZoomFactor: function () {
        return (window.PhStore && window.PhStore.getItem("desktopZoomScale")) || 1;
    },
    /**
     * Returns the logical outer size of the current window (includes title bar and window chrome).
     * @return {Promise<{width: number, height: number}>}
     */
    getWindowSize: async function () {
        if(window.__TAURI__) {
            const currentWindow = window.__TAURI__.window.getCurrent();
            const outerSize = await currentWindow.outerSize();
            const innerSize = await currentWindow.innerSize();
            let size = outerSize;
            if(Phoenix.platform !== 'mac'){
                size = innerSize;
            }
            const scaleFactor = await currentWindow.scaleFactor();
            return {
                width: Math.round(size.width / scaleFactor),
                height: Math.round(size.height / scaleFactor)
            };
        }
        if(window.__ELECTRON__) {
            return {
                width: window.outerWidth,
                height: window.outerHeight
            };
        }
        return {
            width: window.innerWidth,
            height: window.innerHeight
        };
    },
    _openUrlInBrowserWin: function (url, browser) {
        // private API for internal use only. May be removed at any time.
        // Please use NodeUtils.openUrlInBrowser for a platform independent equivalent of this.
        if(!Phoenix.isNativeApp){
            throw new Error("_openUrlInBrowserWin is not supported in browsers");
        }
        if(Phoenix.platform !== "win") {
            throw new Error("_openUrlInBrowserWin is only supported in windows");
        }
        if(window.__TAURI__){
            return window.__TAURI__.invoke('_open_url_in_browser_win', { url, browser });
        }
        if(window.__ELECTRON__){
            return window.electronAPI.openUrlInBrowserWin(url, browser);
        }
    },
    getApplicationSupportDirectory: Phoenix.VFS.getAppSupportDir,
    getExtensionsDirectory: Phoenix.VFS.getExtensionDir,
    getUserDocumentsDirectory: Phoenix.VFS.getUserDocumentsDirectory,
    getUserProjectsDirectory: Phoenix.VFS.getUserProjectsDirectory,
    getTempDirectory: Phoenix.VFS.getTempDir,
    ERR_CODES: ERR_CODES,
    getTimeSinceStartup: function () {
        return Date.now() - Phoenix.startTime; // milliseconds elapsed since app start
    },
    language: navigator.language,
    /**
     * Broadcast an event to all windows (excludes sender).
     * @param {string} eventName - Name of the event
     * @param {*} payload - Event data
     * @returns {Promise<void>}
     */
    emitToAllWindows: async function (eventName, payload) {
        if (!Phoenix.isNativeApp) {
            throw new Error("emitToAllWindows is not supported in browsers");
        }
        if (window.__TAURI__) {
            return window.__TAURI__.event.emit(eventName, payload);
        }
        if (window.__ELECTRON__) {
            return window.electronAPI.emitToAllWindows(eventName, payload);
        }
    },
    /**
     * Send an event to a specific window by label.
     * @param {string} targetLabel - Window label to send to
     * @param {string} eventName - Name of the event
     * @param {*} payload - Event data
     * @returns {Promise<boolean>} True if window found and event sent
     */
    emitToWindow: async function (targetLabel, eventName, payload) {
        if (!Phoenix.isNativeApp) {
            throw new Error("emitToWindow is not supported in browsers");
        }
        if (window.__TAURI__) {
            // Tauri doesn't have direct window-to-window emit, use global emit
            // The listener filters by source if needed
            return window.__TAURI__.event.emit(eventName, payload);
        }
        if (window.__ELECTRON__) {
            return window.electronAPI.emitToWindow(targetLabel, eventName, payload);
        }
        return false;
    },
    /**
     * Listen for events from other windows.
     * @param {string} eventName - Name of the event to listen for
     * @param {Function} callback - Called with (payload) when event received
     * @returns {Function} Unlisten function to remove the listener
     */
    onWindowEvent: function (eventName, callback) {
        if (!Phoenix.isNativeApp) {
            throw new Error("onWindowEvent is not supported in browsers");
        }
        if (window.__TAURI__) {
            let unlisten = null;
            window.__TAURI__.event.listen(eventName, (event) => {
                callback(event.payload);
            }).then(fn => { unlisten = fn; });
            // Return a function that will unlisten when called
            return () => {
                if (unlisten) {
                    unlisten();
                }
            };
        }
        if (window.__ELECTRON__) {
            return window.electronAPI.onWindowEvent(eventName, callback);
        }
        return () => {}; // No-op for unsupported platforms
    },
    /**
     * Captures a screenshot and returns the raw PNG bytes.
     * @param {Object|HTMLElement|string} [rectOrNodeOrSelector] - Area to capture. Can be:
     *   - A rect object `{x, y, width, height}` specifying pixel coordinates
     *   - A DOM element whose bounding rect will be captured
     *   - A jQuery selector string (must match exactly one element)
     *   - Omit to capture the full page
     * @returns {Promise<Uint8Array>} PNG image data
     * @example <caption>Capture a specific rectangle</caption>
     * const bytes = await Phoenix.app.screenShotBinary({
     *     x: 100, y: 100, width: 400, height: 300
     * });
     * @example <caption>Capture a DOM element</caption>
     * const element = document.getElementById("preview");
     * const bytes = await Phoenix.app.screenShotBinary(element);
     * @example <caption>Capture using a selector</caption>
     * const bytes = await Phoenix.app.screenShotBinary("#preview");
     * @example <caption>Capture the full page</caption>
     * const bytes = await Phoenix.app.screenShotBinary();
     */
    screenShotBinary: function (rectOrNodeOrSelector) {
        return _capturePageBinary(rectOrNodeOrSelector);
    },
    /**
     * Captures a screenshot and returns it as a PNG Blob.
     * @param {Object|HTMLElement|string} [rectOrNodeOrSelector] - Area to capture. Can be:
     *   - A rect object `{x, y, width, height}` specifying pixel coordinates
     *   - A DOM element whose bounding rect will be captured
     *   - A jQuery selector string (must match exactly one element)
     *   - Omit to capture the full page
     * @returns {Promise<Blob>} PNG Blob with type "image/png"
     * @example <caption>Display in an image element</caption>
     * const blob = await Phoenix.app.screenShotToBlob("#preview");
     * const url = URL.createObjectURL(blob);
     * document.getElementById("imgOutput").src = url;
     * @example <caption>Draw to a canvas</caption>
     * const blob = await Phoenix.app.screenShotToBlob();
     * const bitmap = await createImageBitmap(blob);
     * ctx.drawImage(bitmap, 0, 0);
     */
    screenShotToBlob: async function (rectOrNodeOrSelector) {
        const bytes = await _capturePageBinary(rectOrNodeOrSelector);
        return new Blob([bytes], { type: "image/png" });
    },
    /**
     * Captures a screenshot and writes it to a PNG file.
     * @param {string} filePathToSave - VFS path to save the PNG file to
     * @param {Object|HTMLElement|string} [rectOrNodeOrSelector] - Area to capture. Can be:
     *   - A rect object `{x, y, width, height}` specifying pixel coordinates
     *   - A DOM element whose bounding rect will be captured
     *   - A jQuery selector string (must match exactly one element)
     *   - Omit to capture the full page
     * @returns {Promise<void>}
     * @throws {Error} If filePathToSave is not a non-empty string
     * @example <caption>Save the full page</caption>
     * await Phoenix.app.screenShotToPNGFile("/project/output/screenshot.png");
     * @example <caption>Save a specific element</caption>
     * await Phoenix.app.screenShotToPNGFile(
     *     "/project/output/preview.png",
     *     "#preview"
     * );
     */
    screenShotToPNGFile: async function (filePathToSave, rectOrNodeOrSelector) {
        if (!filePathToSave || typeof filePathToSave !== 'string') {
            throw new Error("filePathToSave must be a non-empty string");
        }
        const bytes = await _capturePageBinary(rectOrNodeOrSelector);
        return new Promise((resolve, reject) => {
            fs.writeFile(filePathToSave, bytes.buffer, 'binary', (err) => {
                if (err) {
                    reject(err);
                } else {
                    resolve();
                }
            });
        });
    }
};

if(!window.appshell){
    window.appshell = Phoenix;
}
