const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { checkWindowsInstaller } = require('./electron-update-common');

// download-file.js gives the installer of the Electron app this name prefix
const ELECTRON_INSTALLER_PREFIX = "electron-";

const args = process.argv.slice(2); // Skip the first two elements
const appdataDir = args[0];

if(!appdataDir) {
    process.exit(1);
}
const extractPath = path.join(appdataDir, 'installer', "extracted");
const dirContents = fs.readdirSync(extractPath);
console.log("extracted dir contents: ", dirContents);
let exePath;
if(dirContents.length === 1){
    exePath = path.join(extractPath, dirContents[0]);
    if(!exePath.endsWith(".exe")){
        console.error("Cannot resolve upgrade installer exe in: ", extractPath);
        process.exit(1);
    }
} else {
    console.error("Cannot resolve upgrade installer exe in: ", extractPath);
    process.exit(1);
}
// /P is the passive mode of the Tauri installer.
let installerArgs = ['/P'];
if(path.basename(exePath).startsWith(ELECTRON_INSTALLER_PREFIX)){
    // The move from the Tauri app to the Electron app. Its installer has no /P. With --updated it
    // shows only its progress page, and it removes this Tauri install. A Tauri install is always
    // for the current user. Nothing checks a download in the Tauri updater, so check here that
    // the installer has a valid signature.
    const problem = checkWindowsInstaller(exePath, null);
    if(problem){
        console.error(`Update rejected: ${problem}`);
        process.exit(2);
    }
    installerArgs = ['--updated', '/currentuser'];
}
const child = spawn(`${exePath}`, installerArgs, {
    detached: true, // This allows the child process to run independently of its parent.
    stdio: 'ignore' // This is often used in conjunction with detached to avoid keeping the parent's stdio open.
});
child.unref();
process.exit(0);
