/*
 * Shared helpers of the app update scripts of the Electron app on Windows and macOS.
 * See src/extensionsIntegrated/appUpdater/update-electron.js for the flow.
 *
 * The scripts are run with phnode, one process per step, and print their result on standard output.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/**
 * The first file in a folder whose name ends with one of the given suffixes, or null.
 * The installer folder holds one downloaded update at a time.
 * @param {string} folder
 * @param {string[]} suffixes
 * @returns {string|null} full path
 */
function findFileWithSuffix(folder, suffixes) {
    if (!fs.existsSync(folder)) {
        return null;
    }
    const name = fs.readdirSync(folder).find(entry => suffixes.some(suffix => entry.endsWith(suffix)));
    return name ? path.join(folder, name) : null;
}

/**
 * Who signed a Windows executable.
 * @param {string} filePath
 * @returns {{valid: boolean, publisher: string}} publisher is the common name in the certificate
 */
function getWindowsSigner(filePath) {
    // the path goes in through the environment, so that no quoting of it is needed
    const script = '$s = Get-AuthenticodeSignature -LiteralPath $env:PHOENIX_FILE_TO_CHECK;' +
        ' "$($s.Status)|$($s.SignerCertificate.GetNameInfo(0, $false))"';
    const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: { ...process.env, PHOENIX_FILE_TO_CHECK: filePath },
        encoding: 'utf8',
        windowsHide: true
    });
    const [status, publisher] = (result.stdout || '').trim().split('|');
    return { valid: status === 'Valid', publisher: publisher || '' };
}

/**
 * Checks that a downloaded Windows installer has a valid signature: it is signed with a
 * certificate that Windows trusts, and was not changed after that. The name in the certificate
 * is not compared, so that a new certificate of ours can never block updates.
 * An app that is not signed itself (a local build) accepts any installer.
 * @param {string} installerPath
 * @param {string|null} runningExePath null if not known: the installer is then always checked
 * @returns {string|null} null if the installer can be trusted, else the reason
 */
function checkWindowsInstaller(installerPath, runningExePath) {
    if (runningExePath && !getWindowsSigner(runningExePath).valid) {
        console.log('The running app is not signed, the signature of the installer is not checked.');
        return null;
    }
    const installer = getWindowsSigner(installerPath);
    if (!installer.valid) {
        return 'the installer has no valid signature';
    }
    console.log(`The installer is signed by ${installer.publisher}.`);
    return null;
}

/**
 * The Apple team that signed a macOS app, or '' if it has no Developer ID signature
 * (not signed, or signed ad hoc as a local build is).
 * @param {string} appPath
 * @returns {string}
 */
function getMacTeamId(appPath) {
    // codesign prints the details on standard error
    const result = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=2', appPath], { encoding: 'utf8' });
    const match = /^TeamIdentifier=(.+)$/m.exec(`${result.stdout || ''}${result.stderr || ''}`);
    return match && match[1] !== 'not set' ? match[1].trim() : '';
}

/**
 * Checks that a downloaded macOS app has a valid signature of a developer: its files are as
 * they were signed, and it is signed with a Developer ID (it has a team). The team is not
 * compared with that of the running app, so that a change on our side can never block updates.
 * An app that is not signed itself (a local build) accepts any app.
 * @param {string} newAppPath
 * @param {string} runningAppPath
 * @returns {string|null} null if the new app can be trusted, else the reason
 */
function checkMacApp(newAppPath, runningAppPath) {
    if (!getMacTeamId(runningAppPath)) {
        console.log('The running app is not signed, the signature of the update is not checked.');
        return null;
    }
    const verify = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', newAppPath], { encoding: 'utf8' });
    if (verify.status !== 0) {
        return `the signature of the update is not valid: ${(verify.stderr || '').trim()}`;
    }
    if (!getMacTeamId(newAppPath)) {
        return 'the update is not signed by a developer';
    }
    console.log('The update has a valid signature.');
    return null;
}

exports.findFileWithSuffix = findFileWithSuffix;
exports.checkWindowsInstaller = checkWindowsInstaller;
exports.checkMacApp = checkMacApp;
