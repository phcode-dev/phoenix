/*
 * Installs the downloaded update of the Electron app on macOS, when the app quits: unpacks the
 * `.app.tar.gz`, checks its signature and puts the new app in the place of the running one.
 * Usage: phnode electron-install-mac-update.js '{"installerDir": "...", "runningAppPath": ".../Phoenix Code.app"}'
 *        phnode electron-install-mac-update.js '{"checkWritable": true, "runningAppPath": "..."}'
 *
 * With checkWritable it only reports if the app can be replaced by this user (exit code 0) or not (3).
 * Exit code 0: installed. 2: the signature check failed. 1: any other error. The running app is
 * put back if the new one cannot be put in its place. The replaced app and the download are
 * deleted once the app has exited.
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { findFileWithSuffix, checkMacApp } = require('./electron-update-common');

const { installerDir, runningAppPath, checkWritable } = JSON.parse(process.argv[2]);

function run(command, args) {
    const result = spawnSync(command, args, { encoding: 'utf8' });
    if (result.status !== 0) {
        throw new Error(`${command} ${args[0]} failed: ${(result.stderr || '').trim()}`);
    }
}

function isReplaceable(appPath) {
    // An app that macOS runs from a random read only location (App Translocation), or from the
    // disk image it came in, is not installed anywhere.
    if (!appPath.endsWith('.app') || appPath.includes('/AppTranslocation/') || appPath.startsWith('/Volumes/')) {
        return false;
    }
    try {
        fs.accessSync(appPath, fs.constants.W_OK);
        fs.accessSync(path.dirname(appPath), fs.constants.W_OK);
        return true;
    } catch (e) {
        return false;
    }
}

// where the app that is replaced waits until it can be deleted
function getOldAppDir() {
    return path.join(installerDir, 'old-app');
}

/**
 * Deletes folders once the app that started this script (our parent process) is gone, or after
 * two minutes. Runs in a shell that outlives this script and the app.
 * @param {string[]} folders
 */
function deleteWhenAppHasExited(folders) {
    const script = 'n=0; while kill -0 "$0" 2>/dev/null && [ $n -lt 240 ]; do sleep 0.5; n=$((n+1)); done;' +
        ' rm -rf "$@"';
    spawn('/bin/sh', ['-c', script, String(process.ppid), ...folders], {
        detached: true,
        stdio: 'ignore'
    }).unref();
}

function install() {
    const archivePath = findFileWithSuffix(installerDir, ['.app.tar.gz']);
    if (!archivePath) {
        throw new Error(`No update found in ${installerDir}`);
    }
    if (!isReplaceable(runningAppPath)) {
        throw new Error(`Cannot replace ${runningAppPath}`);
    }
    // Unpacked only now: two copies of the app on disk make Finder list it twice in "Open With".
    const extractDir = path.join(installerDir, 'extracted');
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });
    run('/usr/bin/tar', ['-xzf', archivePath, '-C', extractDir]);
    const appName = fs.readdirSync(extractDir).find(name => name.endsWith('.app'));
    if (!appName) {
        throw new Error('The update has no .app in it');
    }
    const newAppPath = path.join(extractDir, appName);
    const problem = checkMacApp(newAppPath, runningAppPath);
    if (problem) {
        fs.rmSync(installerDir, { recursive: true, force: true });
        console.error(`Update rejected: ${problem}`);
        process.exit(2);
    }
    // not fatal: the file we downloaded ourselves normally has no quarantine flag
    spawnSync('/usr/bin/xattr', ['-rd', 'com.apple.quarantine', newAppPath]);

    // Move the running app aside and put the new one in its place. The processes of the running
    // app keep working from the moved folder until they exit. It is deleted only after that:
    // an app whose files are deleted under it does not exit.
    fs.rmSync(getOldAppDir(), { recursive: true, force: true });
    fs.mkdirSync(getOldAppDir(), { recursive: true });
    let oldAppPath = path.join(getOldAppDir(), path.basename(runningAppPath));
    try {
        fs.renameSync(runningAppPath, oldAppPath);
    } catch (e) {
        // the app is on another volume than the app data: keep it next to where it was
        oldAppPath = path.join(path.dirname(runningAppPath), `.${path.basename(runningAppPath)}.old`);
        fs.rmSync(oldAppPath, { recursive: true, force: true });
        fs.renameSync(runningAppPath, oldAppPath);
    }
    try {
        try {
            fs.renameSync(newAppPath, runningAppPath);
        } catch (e) {
            // another volume. -R keeps the symbolic links of the app, -r would follow them.
            run('/bin/cp', ['-R', newAppPath, runningAppPath]);
        }
    } catch (e) {
        fs.rmSync(runningAppPath, { recursive: true, force: true });
        fs.renameSync(oldAppPath, runningAppPath);
        throw e;
    }
    deleteWhenAppHasExited([oldAppPath, installerDir]);
    console.log('Update installed to', runningAppPath);
}

if (checkWritable) {
    process.exit(isReplaceable(runningAppPath) ? 0 : 3);
}
try {
    install();
} catch (error) {
    console.error('Update install failed:', error.message);
    process.exit(1);
}
