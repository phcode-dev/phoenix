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

/**
 * KernalModeTrust is a security mechanism in Phoenix that provides a trust base for core components before any
 * extensions are loaded. It establishes a secure communication channel between core modules and the Tauri shell,
 * preventing unauthorized access to sensitive information by extensions or other potentially malicious code.
 *
 * ## Purpose
 *
 * The primary purposes of KernalModeTrust are:
 *
 * 1. **Secure Boot Process**: Ensures that the application can only boot with a properly initialized trust ring.
 * 2. **Secure Communication**: Enables core modules to communicate securely without worrying about interception by
 *    extensions.
 * 3. **API Key Management**: Provides secure storage and retrieval of Phoenix API keys.
 * 4. **Security Boundary**: Creates a clear security boundary between trusted core components and potentially untrusted
 *    extensions.
 *
 * ## Implementation Details
 *
 * ### Trust Ring Initialization
 *
 * The trust ring is initialized at boot time before any extensions are loaded:
 *
 * 1. Random AES-256 keys and initialization vectors (IV) are generated using the Web Crypto API.
 * 2. These cryptographic materials are stored in the `window.KernalModeTrust` object.
 * 3. The trust relationship is established with the Tauri backend via the `initTrustRing()` function.
 *
 * The trust ring has several important security characteristics:
 *
 * 1. **Memory-Only Storage**: The random AES key-based trust ring is only kept in memory and never persisted to disk.
 * 2. **One-Time Use**: The trust ring is designed for one-time use and is discarded after serving its purpose.
 * 3. **Session Lifetime**: It is maintained in memory only until the end of the Phoenix session.
 * 4. **Tauri Communication**: The trust keys are communicated to the Tauri shell at boot time.
 * 5. **API Response Encryption**: Once an AES key is trusted by the Tauri shell, all sensitive API responses will be
 *   encrypted with this key. This means extensions can still call sensitive APIs but will receive only encrypted
 *   garbage responses without access to the trust key.
 *
 * ### Security Model
 *
 * KernalModeTrust implements a strict security model:
 *
 * 1. **Boot-time Only Access**: The trust ring is only available to code that loads before any extensions.
 * 2. **One-time Trust**: For a given Tauri window, the trust ring can only be set once.
 * 3. **Deliberate Removal**: Before extensions are loaded, `window.KernalModeTrust` is deleted to prevent extensions
 *    from accessing it.
 * 4. **Dismantling Before Restart**: The trust ring must be dismantled before restarting the application. This is a
 *    critical security requirement. If not dismantled, the old trust keys will still be in place when the page reloads,
 *    but the application will lose access to them (as they were only stored in memory). As a result, the Tauri shell
 *    will not trust any sensitive API calls from the reloaded page, as these calls will rely on the old keys that the
 *    new page instance cannot access. This security measure intentionally prevents any page reload from maintaining
 *    trust without explicitly dismantling the old trust ring first, ensuring that malicious code cannot bypass
 *    security by simply reloading the window.
 *
 * ### Cryptographic Implementation
 *
 * KernalModeTrust uses strong cryptography:
 *
 * 1. **AES-256 Encryption**: Uses AES-256 in GCM mode for secure encryption/decryption.
 * 2. **Random Key Generation**: Cryptographically secure random number generation for keys and IVs.
 * 3. **Secure Key Storage**: Keys are stored securely in the Tauri backend(which is stored in OS keychain).
 *
 * ## Security Considerations
 *
 * 1. **Extension Isolation**: Extensions should never have access to KernalModeTrust to prevent potential security
 *    breaches.
 *
 * 2. **One-time Trust**: The trust ring can only be set once per Tauri window, preventing malicious code from replacing
 *    it.
 *
 * 3. **Complete Dismantling**: When dismantling the keyring, it's recommended to reload the page immediately to prevent
 *    any potential exploitation of the system.
 *
 * 4. **Test Environment Handling**: Special handling exists for test environments to ensure tests can run properly
 *    without compromising security.
 *
 * ## Conclusion
 *
 * KernalModeTrust is a critical security component in Phoenix that establishes a trust boundary between core components
 * and extensions. By providing secure communication channels and API key management, it helps maintain the overall
 * security posture of the application.
 * */

// Generate random AES-256 key and GCM nonce/IV
function generateRandomKeyAndIV() {
    // Generate 32 random bytes for AES-256 key
    const keyBytes = new Uint8Array(32);
    crypto.getRandomValues(keyBytes);

    // Generate 12 random bytes for AES-GCM nonce/IV
    const ivBytes = new Uint8Array(12);
    crypto.getRandomValues(ivBytes);

    // Convert to hex strings
    const key = Array.from(keyBytes)
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join('');

    const iv = Array.from(ivBytes)
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join('');

    return { key, iv };
}

async function AESEncryptString(val, key, iv) {
    // Encode string to UTF-8 bytes
    const data = new TextEncoder().encode(val);

    // Convert hex key to bytes
    const keyBytes = new Uint8Array(key.length / 2);
    for (let i = 0; i < key.length; i += 2) {
        keyBytes[i / 2] = parseInt(key.substr(i, 2), 16);
    }

    // Convert hex IV to bytes
    const ivBytes = new Uint8Array(iv.length / 2);
    for (let i = 0; i < iv.length; i += 2) {
        ivBytes[i / 2] = parseInt(iv.substr(i, 2), 16);
    }

    // Import the AES key
    const cryptoKey = await crypto.subtle.importKey(
        'raw',
        keyBytes,
        { name: 'AES-GCM' },
        false,
        ['encrypt']
    );

    // Encrypt the data
    const encryptedBuffer = await crypto.subtle.encrypt(
        {
            name: 'AES-GCM',
            iv: ivBytes
        },
        cryptoKey,
        data
    );

    // Convert encrypted bytes to hex string
    return Array.from(new Uint8Array(encryptedBuffer))
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join('');
}

async function AESDecryptString(val, key, iv) {
    // Convert hex strings to ArrayBuffers
    const encryptedData = new Uint8Array(val.length / 2);
    for (let i = 0; i < val.length; i += 2) {
        encryptedData[i / 2] = parseInt(val.substr(i, 2), 16);
    }

    const keyBytes = new Uint8Array(key.length / 2);
    for (let i = 0; i < key.length; i += 2) {
        keyBytes[i / 2] = parseInt(key.substr(i, 2), 16);
    }

    const ivBytes = new Uint8Array(iv.length / 2);
    for (let i = 0; i < iv.length; i += 2) {
        ivBytes[i / 2] = parseInt(iv.substr(i, 2), 16);
    }

    // Import the AES key
    const cryptoKey = await crypto.subtle.importKey(
        'raw',
        keyBytes,
        { name: 'AES-GCM' },
        false,
        ['decrypt']
    );

    // Decrypt the data
    const decryptedBuffer = await crypto.subtle.decrypt(
        {
            name: 'AES-GCM',
            iv: ivBytes
        },
        cryptoKey,
        encryptedData
    );

    // Convert back to string
    return new TextDecoder('utf-8').decode(decryptedBuffer);
}

const TEMP_KV_TRUST_FOR_TESTSUITE = "TEMP_KV_TRUST_FOR_TESTSUITE";
function _selectKeys() {
    if (Phoenix.isTestWindow) {
        // this could be an iframe in a spec runner window or the spec runner window itself.
        const kvj = window.top.sessionStorage.getItem(TEMP_KV_TRUST_FOR_TESTSUITE);
        if(!kvj) {
            const kv = generateRandomKeyAndIV();
            window.top.sessionStorage.setItem(TEMP_KV_TRUST_FOR_TESTSUITE, JSON.stringify(kv));
            return kv;
        }
        try{
            return JSON.parse(kvj);
        } catch (e) {
            console.error("Error parsing test suite trust keyring, defaulting to random which may not work!", e);
        }
    }
    return generateRandomKeyAndIV();
}

const CRED_KEY_API = Phoenix.isTestWindow ? "API_KEY_TEST" : "API_KEY";
const CRED_KEY_PROMO = Phoenix.isTestWindow ? "PROMO_GRANT_KEY_TEST" : "PROMO_GRANT_KEY";
const SIGNATURE_SALT_KEY = Phoenix.isTestWindow ? "SIGNATURE_SALT_KEY_TEST" : "SIGNATURE_SALT_KEY";
const VERSION_PORTER_KEY = Phoenix.isTestWindow ? "VERSION_PORTER_TEST" : "VERSION_PORTER";
const { key, iv } = _selectKeys();

let _trustRingReadyResolve;
let _trustRingReady = new Promise(resolve => {
    _trustRingReadyResolve = resolve;
});

// ---- The OS keychain ----
// These three talk to the OS keychain through the shell. Only the safe key (below) is kept there now.

async function _setKeychainCredential(credKey, secret) {
    await _trustRingReady;
    if(!window.__IS_NATIVE_SHELL__){
        throw new Error("Phoenix API key can only be set in native shell!");
    }
    if(!credKey){
        throw new Error("credKey is required to set credential!");
    }
    if(window.__TAURI__) {
        return window.__TAURI__.tauri.invoke("store_credential", {scopeName: credKey, secretVal: secret});
    }
    if(window.__ELECTRON__) {
        return window.electronAPI.storeCredential(credKey, secret);
    }
}

async function _getKeychainCredential(credKey) {
    await _trustRingReady;
    if(!window.__IS_NATIVE_SHELL__){
        throw new Error("Phoenix API key can only be get in native shell!");
    }
    if(!credKey){
        throw new Error("credKey is required to get credential!");
    }
    let encryptedKey;
    if(window.__TAURI__) {
        encryptedKey = await window.__TAURI__.tauri.invoke("get_credential", {scopeName: credKey});
    } else if(window.__ELECTRON__) {
        encryptedKey = await window.electronAPI.getCredential(credKey);
    }
    if(!encryptedKey){
        return null;
    }
    return AESDecryptString(encryptedKey, key, iv);
}

async function _removeKeychainCredential(credKey) {
    await _trustRingReady;
    if(!window.__IS_NATIVE_SHELL__){
        throw new Error("Phoenix API key can only be removed in native shell!");
    }
    if(!credKey){
        throw new Error("credKey is required to remove credential!");
    }
    if(window.__TAURI__) {
        return window.__TAURI__.tauri.invoke("delete_credential", {scopeName: credKey});
    }
    if(window.__ELECTRON__) {
        return window.electronAPI.deleteCredential(credKey);
    }
}

// ---- The credential store ----
// Credentials (login, trial grant, signature salt) are AES-GCM encrypted with the safe key and kept in
// PhStore. The safe key is one random key for each user, and it is the only thing we keep in the OS keychain.
// It is read once when the app starts.
//
// Why not keep every credential in the keychain, as we did before: a keychain call takes several ms and each
// one runs on its own. Sign in, sign out and the checks in between sent calls that overlapped, and a save
// could land after the delete that was sent later, which brought a signed out login back. In Windows a read
// that overlapped a delete was seen to return the deleted value. PhStore reads and writes are immediate and
// in order within a window, other windows are told about a change within a second or so, and the keychain is
// out of the picture after the one read at start.
const SAFE_KEY_NAME = Phoenix.isTestWindow ? "SAFE_KEY_TEST" : "SAFE_KEY";
const CRED_STORE_PREFIX = "phCred_";
const CRED_STORE_MIGRATED_KEY = "phCredMigratedFromKeychain";
const SAFE_KEY_HEX_LENGTH = 64; // AES-256
// The safe key is read from the keychain when the app starts. The keychain can be busy, locked or slow then,
// so we keep trying for this long before giving up. Every credential call waits for the safe key, so this is
// also the longest that a credential call can be held up, once, at start.
const SAFE_KEY_GIVE_UP_AFTER_MS = 20000;
const SAFE_KEY_RETRY_DELAY_MS = 500;
const PHSTORE_WAIT_POLL_MS = 10;

function _isValidSafeKey(safeKey) {
    return typeof safeKey === "string" && safeKey.length === SAFE_KEY_HEX_LENGTH && /^[0-9a-f]+$/.test(safeKey);
}

function _delay(timeMs) {
    return new Promise(resolve => setTimeout(resolve, timeMs));
}

async function _readOrCreateSafeKey() {
    let safeKey = await _getKeychainCredential(SAFE_KEY_NAME);
    if(!_isValidSafeKey(safeKey)) {
        safeKey = generateRandomKeyAndIV().key;
        await _setKeychainCredential(SAFE_KEY_NAME, safeKey);
        // Another window may have created the key in the same moment. Use what the keychain has now,
        // so that the windows settle on one key.
        const storedKey = await _getKeychainCredential(SAFE_KEY_NAME);
        if(_isValidSafeKey(storedKey)) {
            safeKey = storedKey;
        }
    }
    return safeKey;
}

function _rejectAfter(timeMs, message) {
    let timer;
    const promise = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeMs);
    });
    return {promise, cancel: () => clearTimeout(timer)};
}

/**
 * Reads the safe key from the keychain, creating it at first use. Keeps trying for SAFE_KEY_GIVE_UP_AFTER_MS,
 * whether the keychain fails or just does not answer (Eg. a macOS keychain prompt that nobody answers).
 * Only after that a key that lives for this run alone is used: the app works, saved credentials cannot be
 * read and what is saved in this run cannot be read in the next, so the user has to sign in again.
 * Never rejects.
 */
async function _loadSafeKey() {
    const Metrics = window.Metrics;
    const giveUpTime = Date.now() + SAFE_KEY_GIVE_UP_AFTER_MS;
    let attempt = 0;
    while(Date.now() < giveUpTime) {
        attempt++;
        // an attempt that does not answer is not waited on past the give up time
        const timeout = _rejectAfter(giveUpTime - Date.now(), "Timed out reading the safe key from the keychain");
        try {
            return await Promise.race([_readOrCreateSafeKey(), timeout.promise]);
        } catch (e) {
            console.error(`Could not read the safe key from the keychain (attempt ${attempt})`, e);
            Metrics && Metrics.countEvent(Metrics.EVENT_TYPE.AUTH, "safeKey", "retry");
        } finally {
            timeout.cancel();
        }
        if(Date.now() + SAFE_KEY_RETRY_DELAY_MS < giveUpTime) {
            await _delay(SAFE_KEY_RETRY_DELAY_MS);
        } else {
            break;
        }
    }
    console.error(`Safe key could not be read in ${SAFE_KEY_GIVE_UP_AFTER_MS}ms, ` +
        "credentials will not be remembered after this run.");
    Metrics && Metrics.countEvent(Metrics.EVENT_TYPE.AUTH, "safeKey", "Err");
    return generateRandomKeyAndIV().key;
}

async function _waitForPhStore() {
    // storage.js is loaded right after this module
    while(!window.PhStore) {
        await _delay(PHSTORE_WAIT_POLL_MS);
    }
    await window.PhStore.storageReadyPromise;
    return window.PhStore;
}

function _credStoreKey(credKey) {
    return CRED_STORE_PREFIX + credKey;
}

// The newest write or remove of each credential. Encryption is async, so a save that was asked for before a
// remove could finish after it. Each save notes this count when it starts and is dropped if a later save or
// remove of the same credential came in while it was encrypting. The latest request wins.
const _credWriteCount = {};
const _watchedCredKeys = {};
const _credChangeListeners = [];

function _watchCredential(PhStore, credKey) {
    if(_watchedCredKeys[credKey]) {
        return;
    }
    _watchedCredKeys[credKey] = true;
    const storeKey = _credStoreKey(credKey);
    // PhStore only takes in the changes made by other windows for the keys that are watched
    PhStore.watchExternalChanges(storeKey);
    PhStore.on(storeKey, (_event, changeType) => {
        if(changeType !== PhStore.CHANGE_TYPE_EXTERNAL) {
            return;
        }
        for(const listener of _credChangeListeners) {
            try {
                listener(credKey);
            } catch (e) {
                console.error("Credential change listener failed", e);
            }
        }
    });
}

/**
 * Calls the listener with the credential key when another Phoenix window saved or removed a credential.
 * @param {function(string)} listener
 */
function onCredentialChangedInOtherWindow(listener) {
    _credChangeListeners.push(listener);
}

async function _writeToCredStore(PhStore, safeKey, credKey, secret) {
    const writeCount = _credWriteCount[credKey] = (_credWriteCount[credKey] || 0) + 1;
    // a new nonce for every save, the same nonce must never be used twice with one key in AES-GCM
    const nonce = generateRandomKeyAndIV().iv;
    const encrypted = await AESEncryptString(secret, safeKey, nonce);
    if(_credWriteCount[credKey] !== writeCount) {
        return;
    }
    PhStore.setItem(_credStoreKey(credKey), {v: 1, iv: nonce, d: encrypted});
}

/**
 * One time: takes the credentials that an older version kept in the keychain into the credential store.
 * The marker is written before anything is read, so that a keychain that hangs or fails is not tried again
 * at every start. The keychain entries are left as they are, an older version can still use them.
 */
async function _migrateFromKeychain(PhStore, safeKey) {
    if(Phoenix.isTestWindow || PhStore.getItem(CRED_STORE_MIGRATED_KEY)) {
        return;
    }
    PhStore.setItem(CRED_STORE_MIGRATED_KEY, Date.now());
    for(const credKey of [CRED_KEY_API, CRED_KEY_PROMO, SIGNATURE_SALT_KEY]) {
        try {
            if(PhStore.getItem(_credStoreKey(credKey))) {
                continue;
            }
            const secret = await _getKeychainCredential(credKey);
            if(secret !== null && secret !== undefined) {
                await _writeToCredStore(PhStore, safeKey, credKey, secret);
            }
        } catch (e) {
            console.error("Could not take the saved credential from the keychain: " + credKey, e);
        }
    }
}

let _credStorePromise;
/**
 * Resolves to {PhStore, safeKey} once the credential store can be used. Never rejects.
 */
function _getCredStore() {
    if(!_credStorePromise) {
        _credStorePromise = (async () => {
            const [PhStore, safeKey] = await Promise.all([_waitForPhStore(), _loadSafeKey()]);
            for(const credKey of [CRED_KEY_API, CRED_KEY_PROMO, SIGNATURE_SALT_KEY]) {
                _watchCredential(PhStore, credKey);
            }
            await _migrateFromKeychain(PhStore, safeKey);
            return {PhStore, safeKey};
        })();
    }
    return _credStorePromise;
}

async function setCredential(credKey, secret) {
    if(!window.__IS_NATIVE_SHELL__){
        throw new Error("Phoenix API key can only be set in native shell!");
    }
    if(!credKey){
        throw new Error("credKey is required to set credential!");
    }
    const {PhStore, safeKey} = await _getCredStore();
    _watchCredential(PhStore, credKey);
    const secretString = (secret === null || secret === undefined) ? "" : `${secret}`;
    await _writeToCredStore(PhStore, safeKey, credKey, secretString);
}

async function getCredential(credKey) {
    if(!window.__IS_NATIVE_SHELL__){
        throw new Error("Phoenix API key can only be get in native shell!");
    }
    if(!credKey){
        throw new Error("credKey is required to get credential!");
    }
    const {PhStore, safeKey} = await _getCredStore();
    _watchCredential(PhStore, credKey);
    const saved = PhStore.getItem(_credStoreKey(credKey));
    if(!saved || typeof saved.d !== "string" || typeof saved.iv !== "string"){
        return null;
    }
    try {
        return await AESDecryptString(saved.d, safeKey, saved.iv);
    } catch (e) {
        // saved with another safe key, or changed by hand. Same as not saved.
        console.error("Saved credential cannot be read, ignoring it: " + credKey);
        return null;
    }
}

/**
 * Removes a saved credential. Removing one that is not there is not an error.
 */
async function removeCredential(credKey) {
    if(!window.__IS_NATIVE_SHELL__){
        throw new Error("Phoenix API key can only be removed in native shell!");
    }
    if(!credKey){
        throw new Error("credKey is required to remove credential!");
    }
    const {PhStore} = await _getCredStore();
    _watchCredential(PhStore, credKey);
    // drops any save of this credential that is still encrypting
    _credWriteCount[credKey] = (_credWriteCount[credKey] || 0) + 1;
    PhStore.removeItem(_credStoreKey(credKey));
}

let _dismatled = false;
async function dismantleKeyring() {
    await _trustRingReady;
    if(_dismatled){
        throw new Error("Keyring can only be dismantled once!");
        // and once dismantled, the next line should be reload page. this is a strict security posture requirement to
        // prevent extensions from stealing sensitive info from system key ring as once the trust in invalidated,
        // the tauri get_system key ring cred apis will work for anyone who does the first call.
    }
    _dismatled = true;
    if(!key || !iv){
        console.error("Invalid kernal keys supplied to shutdown. Ignoring kernal trust reset at shutdown.");
        return;
    }
    if(!window.__IS_NATIVE_SHELL__){
        return;
    }
    let result;
    if(window.__TAURI__) {
        result = await window.__TAURI__.tauri.invoke("remove_trust_window_aes_key", {key, iv});
    } else if(window.__ELECTRON__) {
        result = await window.electronAPI.removeTrustWindowAesKey(key, iv);
    }
    // After dismantling, reset the gate so credential APIs block until a new trust ring is established
    _trustRingReady = new Promise(resolve => {
        _trustRingReadyResolve = resolve;
    });
    return result;
}

export async function initTrustRing() {
    if(!window.__IS_NATIVE_SHELL__){
        _trustRingReadyResolve();
        return;
    }
    // this will only work once in a window unless dismantleKeyring is called. So this is safe as
    // a public export as essentially this is a fn that only works in the boot and shutdown phase.
    try {
        if(window.__TAURI__) {
            await window.__TAURI__.tauri.invoke("trust_window_aes_key", {key, iv});
        } else if(window.__ELECTRON__) {
            await window.electronAPI.trustWindowAesKey(key, iv);
        }
    } catch(e) {
        // Trust may already be established for this window (e.g., iframe reusing parent's trust).
        // This is expected for tests and not an error - the trust ring is still functional. But for live this is
        // a critical error that should never happen.
        window.logger && window.logger.reportError(e, "Error establishing trust ring");
        const Metrics = window.Metrics;
        Metrics && Metrics.countEvent(Metrics.EVENT_TYPE.ERROR, "trustRing", "initFailed");
    }
    _trustRingReadyResolve();

    await _portCredentials();
}
async function reinstallCreds() {
    if(!window.__IS_NATIVE_SHELL__){
        throw new Error("reinstallCreds can only be called in native shell!");
    }
    // The safe key is the only thing we keep in the keychain. Remove and save it again so that the keychain
    // item belongs to the app as it is signed now.
    const {safeKey} = await _getCredStore();
    try {
        await _removeKeychainCredential(SAFE_KEY_NAME);
    } catch (e) {
        // nothing to remove
    }
    await _setKeychainCredential(SAFE_KEY_NAME, safeKey);

    const currentVersion = Phoenix.metadata.version;
    await setCredential(VERSION_PORTER_KEY, currentVersion);
}

/**
 * Handles keychain credential portability across app versions on macOS.
 * not a problem in windows/linux.
 *
 * On macOS, the system keychain ties stored credentials to the app’s code signature.
 * If the signature changes (for example: running a debug build, unsigned dev build,
 * or re-signed binary), macOS will repeatedly prompt the user for their password
 * every time credentials are accessed. This does not usually happen in official
 * signed release builds, but it can be disruptive during development.
 *
 * To reduce this annoyance, we track the app version in the keychain. If the
 * stored version and the current version don’t match, we reinstall credentials
 * under the new signature so that future keychain access works without constant
 * prompts.
 */
async function _portCredentials() {
    if(!Phoenix.isNativeApp || Phoenix.platform === "win" || Phoenix.platform === "linux") {
        return;
    }
    try {
        const storedVersion = await getCredential(VERSION_PORTER_KEY);
        const currentVersion = Phoenix.metadata.version;

        if (!storedVersion && currentVersion) {
            // First boot or version key doesn't exist, set it
            await setCredential(VERSION_PORTER_KEY, currentVersion);
        } else if (storedVersion && currentVersion && storedVersion !== currentVersion) {
            // Version changed, reinstall credentials
            console.log(`Version changed from ${storedVersion} to ${currentVersion}, reinstalling credentials`);
            // Update stored version first to prevent races with multi phoenix windows
            await setCredential(VERSION_PORTER_KEY, currentVersion);
            await reinstallCreds();
        }
    } catch (error) {
        console.error("Error during version-based credential check:", error);
    }
}

const FALLBACK_SALT = 'fallback-salt-2f309322-b32d-4d59-85b4-2baef666a9f4';
let currentSalt;

/**
 * Attempt to get or create the trusted key (salt) from the credential store.
 * Returns the salt string on success, or null if getCredential throws.
 */
async function _getTrustedKeyInternal() {
    try {
        let salt = await getCredential(SIGNATURE_SALT_KEY);
        if (!salt) {
            // Generate and store new salt
            salt = crypto.randomUUID();
            await setCredential(SIGNATURE_SALT_KEY, salt);
        }
        return salt;
    } catch (error) {
        console.error("Error in _getTrustedKeyInternal:", error);
        return null;
    }
}

const MAX_SALT_RETRIES = 2;

/**
 * Get per-user trusted key (salt) for signature generation, creating and persisting one if it doesn't exist.
 * Used for signing cached data to prevent tampering.
 */
async function getTrustedKey() {
    if (currentSalt) {
        return currentSalt;
    }

    if (Phoenix.isNativeApp) {
        // Native app: use credential store with retries
        let salt = await _getTrustedKeyInternal();
        const Metrics = window.Metrics;
        for (let i = 0; i < MAX_SALT_RETRIES && !salt; i++) {
            console.warn(`Retrying _getTrustedKeyInternal (attempt ${i + 2})`);
            Metrics && Metrics.countEvent(Metrics.EVENT_TYPE.AUTH, "saltGet", "retry");
            salt = await _getTrustedKeyInternal();
        }
        if (salt) {
            currentSalt = salt;
            return salt;
        }
        // All retries exhausted, fall back
        console.error("All salt retrieval attempts failed, using fallback salt");
        Metrics && Metrics.countEvent(Metrics.EVENT_TYPE.AUTH, "saltGet", "Err");
        currentSalt = FALLBACK_SALT;
        return FALLBACK_SALT;
    }

    // In browser app, there is no way to securely store salt without extensions being able to
    // read it. Return a static salt for basic integrity checking.
    currentSalt = FALLBACK_SALT;
    return FALLBACK_SALT;
}

/**
 * Generates an SHA-256 hash signature of the provided data string combined with a salt.
 *
 * @param {string} dataString - The input data string that needs to be signed.
 * @param {string} [salt] - A Optional salt value to combine with the data string for additional uniqueness.
 * @return {Promise<string>} A promise that resolves to the generated SHA-256 hash signature as a hexadecimal string.
 */
async function generateDataSignature(dataString, salt) {
    const signatureData = salt ? dataString + "|" + salt : dataString;
    const encoder = new TextEncoder();
    const dataBuffer = encoder.encode(signatureData);
    const hashBuffer = await crypto.subtle.digest('SHA-256', dataBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Validates the provided data signature by comparing it to an expected signature.
 *
 * @param {string} data - The data to validate the signature against.
 * @param {string} signature - The actual signature to be validated.
 * @param {string} salt - The salt used in generating the expected signature.
 * @return {Promise<boolean>} A promise resolving to true if the signature is valid, otherwise false.
 */
async function validateDataSignature(data, signature, salt) {
    if (!signature) {
        return false;
    }
    const expectedSignature = await generateDataSignature(data, salt);
    return signature === expectedSignature;
}

// this key is set at boot time as a trust base for all the core components before any extensions are loaded.
// just before extensions are loaded, this key is blanked. This can be used by core modules to talk with other
// core modules securely without worrying about interception by extensions.
// KernalModeTrust should only be available within all code that loads before the first default/any extension.
window.KernalModeTrust = {
    CRED_KEY_API,
    CRED_KEY_PROMO,
    SIGNATURE_SALT_KEY,
    aesKeys: { key, iv },
    setCredential,
    getCredential,
    removeCredential,
    onCredentialChangedInOtherWindow,
    AESEncryptString,
    AESDecryptString,
    generateRandomKeyAndIV,
    dismantleKeyring,
    generateDataSignature,
    validateDataSignature,
    reinstallCreds,
    getTrustedKey
};
// Pass the trust ring reference to phoenix-builder (MCP) before it is
// nuked from window.  The builder needs dismantleKeyring() for reload.
if (window._phoenixBuilder && window._phoenixBuilder.setKernalModeTrust) {
    window._phoenixBuilder.setKernalModeTrust(window.KernalModeTrust);
}
if(Phoenix.isSpecRunnerWindow){
    window.specRunnerTestKernalModeTrust = window.KernalModeTrust;
}
// key is 64 hex characters, iv is 24 hex characters
