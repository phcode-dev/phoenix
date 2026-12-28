/*
 * Downloads the update of the Electron app: the setup exe on Windows, the `.app.tar.gz` on macOS.
 * Usage: phnode electron-download-update.js '{"downloadURL": "...", "installerDir": "...", "runningAppPath": "..."}'
 *
 * Prints `progress:<percent>:<total MB>` while it downloads, and `InstallerPath,<file>` at the end.
 * Windows: the installer must have a valid signature (runningAppPath is the exe of the app, an
 * app that is not signed skips the check). The macOS app is checked when it is unpacked, see electron-install-mac-update.js.
 * Exit code 0: downloaded. 2: the signature check failed. 1: any other error.
 */
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const fs = require('fs');
const path = require('path');
const { checkWindowsInstaller } = require('./electron-update-common');

const EVENT_PROGRESS = "progress:";
const EVENT_INSTALL_PATH = "InstallerPath,"; // a comma, as a windows path has a colon
const ALLOWED_SUFFIXES = ['.exe', '.app.tar.gz'];

const { downloadURL, installerDir, runningAppPath } = JSON.parse(process.argv[2]);
const fileName = path.basename(new URL(downloadURL).pathname);
const savePath = path.join(installerDir, fileName);

async function getFileSize(url) {
    try {
        const response = await fetch(url, { method: 'HEAD' });
        return response.ok ? (parseInt(response.headers.get('content-length')) || 0) : 0;
    } catch (error) {
        return 0;
    }
}

async function downloadFile(url, outputPath) {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
    }
    const totalBytes = parseInt(response.headers.get('content-length')) || 0;
    let downloadedBytes = 0, previousPercent = -1;
    const progressStream = new Transform({
        transform(chunk, encoding, callback) {
            downloadedBytes += chunk.length;
            if (totalBytes) {
                const percent = Math.floor((downloadedBytes / totalBytes) * 100);
                if (percent !== previousPercent) {
                    previousPercent = percent;
                    console.log(`${EVENT_PROGRESS}${percent}:${Math.floor(totalBytes / 1024 / 1024)}`);
                }
            }
            callback(null, chunk);
        }
    });
    await pipeline(response.body, progressStream, fs.createWriteStream(outputPath));
}

async function main() {
    if (!ALLOWED_SUFFIXES.some(suffix => fileName.endsWith(suffix))) {
        throw new Error(`Not an update file of this app: ${fileName}`);
    }
    const totalBytes = await getFileSize(downloadURL);
    const existingSize = fs.existsSync(savePath) ? fs.statSync(savePath).size : -1;
    if (totalBytes && existingSize === totalBytes) {
        console.log('The update is already downloaded.');
        console.log(`${EVENT_PROGRESS}100:${Math.floor(totalBytes / 1024 / 1024)}`);
    } else {
        // a first download, a broken download, or the download of an older update: start clean
        await fs.promises.rm(installerDir, { recursive: true, force: true });
        fs.mkdirSync(installerDir, { recursive: true });
        console.log(`Downloading ${downloadURL} to ${savePath}`);
        await downloadFile(downloadURL, savePath);
    }
    if (process.platform === 'win32') {
        const problem = checkWindowsInstaller(savePath, runningAppPath);
        if (problem) {
            console.error(`Update rejected: ${problem}`);
            await fs.promises.rm(installerDir, { recursive: true, force: true });
            process.exit(2);
        }
    }
    console.log(`${EVENT_INSTALL_PATH}${savePath}`);
}

main().catch(error => {
    console.error('Update download failed:', error.message);
    process.exit(1);
});
