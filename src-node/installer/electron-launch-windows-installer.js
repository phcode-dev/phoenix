/*
 * Starts the downloaded setup exe of the Electron app when the app quits, and returns at once.
 * The installer runs on after the app has closed.
 * Usage: phnode electron-launch-windows-installer.js <json>
 *   json: {"installerDir": "...", "runningAppPath": "...", "installerArgs": [...]}
 *
 * The signature of the installer is checked again here, as time has passed since the download.
 * Exit code 0: the installer was started. 2: the signature check failed. 1: any other error.
 */
const { spawn } = require('child_process');
const { findFileWithSuffix, checkWindowsInstaller } = require('./electron-update-common');

const { installerDir, runningAppPath, installerArgs } = JSON.parse(process.argv[2]);

const installerPath = findFileWithSuffix(installerDir, ['.exe']);
if (!installerPath) {
    console.error('No installer found in', installerDir);
    process.exit(1);
}
const problem = checkWindowsInstaller(installerPath, runningAppPath);
if (problem) {
    console.error(`Update rejected: ${problem}`);
    process.exit(2);
}
const child = spawn(installerPath, installerArgs || [], {
    detached: true, // the installer has to outlive the app
    stdio: 'ignore'
});
child.on('error', error => {
    console.error('Could not start the installer:', error.message);
    process.exit(1);
});
child.on('spawn', () => {
    child.unref();
    process.exit(0);
});
