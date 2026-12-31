import { spawn, execFile } from "child_process";
import { LogBuffer } from "./log-buffer.js";

const IS_WINDOWS = process.platform === "win32";
const GRACEFUL_STOP_MS = 5000;
const FORCED_STOP_MS = 3000;
const STOP_POLL_MS = 200;

/**
 * The app is started through a shell and npm, so the Electron app is a grandchild of the process we hold.
 * A signal to that process alone ends the shell and leaves npm and the app running. On Linux and macOS the
 * shell is the leader of its own process group, and the whole group is signalled. Windows has no process
 * groups: taskkill ends the process tree, always by force.
 */
function signalProcessTree(pid, signal) {
    if (IS_WINDOWS) {
        return new Promise(resolve => {
            execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => resolve());
        });
    }
    try {
        process.kill(-pid, signal);
    } catch (err) {
        // ESRCH: the group is already gone
    }
    return Promise.resolve();
}

/** Linux and macOS: true while a process of the group is alive. */
function isProcessGroupAlive(pid) {
    try {
        process.kill(-pid, 0);
        return true;
    } catch (err) {
        return err.code === "EPERM";
    }
}

export function createProcessManager() {
    let childProcess = null;
    const terminalLogs = new LogBuffer();

    function start(phoenixDesktopPath) {
        if (childProcess) {
            throw new Error("Phoenix is already running. Stop it first.");
        }

        return new Promise((resolve, reject) => {
            const child = spawn("npm", ["run", "serve:electron"], {
                cwd: phoenixDesktopPath,
                shell: true,
                // its own process group, so that stop() can end npm and the app with the shell
                detached: !IS_WINDOWS,
                stdio: ["ignore", "pipe", "pipe"],
                env: { ...process.env }
            });

            childProcess = child;

            child.stdout.on("data", (data) => {
                const text = data.toString();
                terminalLogs.push({
                    stream: "stdout",
                    text,
                    timestamp: new Date().toISOString()
                });
            });

            child.stderr.on("data", (data) => {
                const text = data.toString();
                terminalLogs.push({
                    stream: "stderr",
                    text,
                    timestamp: new Date().toISOString()
                });
            });

            child.on("error", (err) => {
                terminalLogs.push({
                    stream: "stderr",
                    text: `Process error: ${err.message}`,
                    timestamp: new Date().toISOString()
                });
                childProcess = null;
                reject(err);
            });

            child.on("exit", (code, signal) => {
                terminalLogs.push({
                    stream: "stderr",
                    text: `Process exited with code=${code} signal=${signal}`,
                    timestamp: new Date().toISOString()
                });
                childProcess = null;
            });

            // Give the process a moment to start or fail
            setTimeout(() => {
                if (childProcess) {
                    resolve({ pid: child.pid });
                }
            }, 500);
        });
    }

    function stop() {
        if (!childProcess) {
            return Promise.resolve({ success: true, message: "No process running" });
        }
        const child = childProcess;
        const pid = child.pid;
        let shellExited = false;
        child.once("exit", () => { shellExited = true; });

        // The shell exits at once on the signal, the app takes longer to shut down. Stopped means that
        // nothing of the tree is left.
        const isStopped = () => (IS_WINDOWS ? shellExited : !isProcessGroupAlive(pid));
        const waitUntilStopped = (maxMs) => new Promise(resolve => {
            const deadline = Date.now() + maxMs;
            const check = () => {
                if (isStopped() || Date.now() >= deadline) {
                    resolve(isStopped());
                    return;
                }
                setTimeout(check, STOP_POLL_MS);
            };
            check();
        });

        return (async () => {
            await signalProcessTree(pid, "SIGTERM");
            let stopped = await waitUntilStopped(GRACEFUL_STOP_MS);
            let forced = IS_WINDOWS;
            if (!stopped) {
                forced = true;
                await signalProcessTree(pid, "SIGKILL");
                stopped = await waitUntilStopped(FORCED_STOP_MS);
            }
            if (childProcess === child) {
                childProcess = null;
            }
            return { success: stopped, forced };
        })();
    }

    function isRunning() {
        return childProcess !== null;
    }

    function getPid() {
        return childProcess ? childProcess.pid : null;
    }

    function getTerminalLogs(sinceLast) {
        if (sinceLast) {
            return terminalLogs.getSinceLastRead();
        }
        return terminalLogs.getAll();
    }

    function clearTerminalLogs() {
        terminalLogs.clear();
    }

    function getTerminalLogsTotalPushed() {
        return terminalLogs.totalPushed();
    }

    /** Give each agent its own read/clear position without deleting another agent's log history. */
    function createSessionView() {
        const reader = terminalLogs.createReader();
        return {
            start, stop, isRunning, getPid, getTerminalLogsTotalPushed,
            getTerminalLogs: reader.get,
            clearTerminalLogs: reader.clear
        };
    }

    return {
        start,
        stop,
        isRunning,
        getPid,
        getTerminalLogs,
        clearTerminalLogs,
        getTerminalLogsTotalPushed,
        createSessionView
    };
}
