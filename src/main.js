const { app, BrowserWindow, ipcMain, dialog, shell, session, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, exec, execSync, execFile } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);
const execFilePromise = util.promisify(execFile);

let mainWindow = null;
let settings = {};
const settingsPath = path.join(app.getPath('userData'), 'settings.json');

// Default configurations
const defaultSettings = {
    downloadFolder: path.join(app.getPath('downloads'), 'Amayori Domestika'),
    cookies: [],
    _credentials_: '',
    subtitleLangs: ['en'],
    transcode: false,
    useNvenc: false,
    concurrency: 3
};

// Load settings
function loadSettings() {
    try {
        if (fs.existsSync(settingsPath)) {
            const data = fs.readFileSync(settingsPath, 'utf-8');
            settings = { ...defaultSettings, ...JSON.parse(data) };
        } else {
            settings = { ...defaultSettings };
            saveSettings();
        }
    } catch (e) {
        console.error('Failed to load settings:', e);
        settings = { ...defaultSettings };
    }
}

// Save settings
function saveSettings() {
    try {
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
    } catch (e) {
        console.error('Failed to save settings:', e);
    }
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1100,
        height: 750,
        minWidth: 800,
        minHeight: 600,
        show: false,
        frame: true, // Standard titlebar with windows controls
        title: "Amayori Domestika Downloader",
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true
        }
    });

    mainWindow.loadFile(path.join(__dirname, 'index.html'));

    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

// Restore persisted cookies into the session at startup
async function restoreSavedCookies() {
    if (!settings.cookies || settings.cookies.length === 0) return;
    const ses = session.defaultSession;
    for (const cookie of settings.cookies) {
        try {
            const domain = cookie.domain || '.domestika.org';
            const url = `https://${domain.replace(/^\./, '')}/`;
            await ses.cookies.set({
                url,
                name: cookie.name,
                value: cookie.value,
                domain,
                path: cookie.path || '/'
            });
        } catch (e) {
            console.warn(`Could not restore cookie ${cookie.name}:`, e.message);
        }
    }
    // Also restore _credentials_ if present
    if (settings._credentials_) {
        try {
            await ses.cookies.set({
                url: 'https://www.domestika.org/',
                name: '_credentials_',
                value: settings._credentials_,
                domain: '.domestika.org',
                path: '/'
            });
        } catch (e) {
            console.warn('Could not restore _credentials_ cookie:', e.message);
        }
    }
    console.log('[Session] Restored saved cookies from settings.');
}

// Initialize Application
app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    loadSettings();
    createWindow();
    // Restore cookies after window creation so session is ready
    await restoreSavedCookies();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

// IPC Handler Registrations

// 1. Settings management
ipcMain.handle('get-settings', () => {
    return settings;
});

ipcMain.handle('save-settings', (event, newSettings) => {
    settings = { ...settings, ...newSettings };
    saveSettings();
    return settings;
});

ipcMain.handle('select-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory']
    });
    if (!result.canceled && result.filePaths.length > 0) {
        return result.filePaths[0];
    }
    return null;
});

// 2. Binary Tooling (N_m3u8DL-RE verification and download)
function getBinaryName() {
    return process.platform === 'win32' ? 'N_m3u8DL-RE.exe' : 'N_m3u8DL-RE';
}

/**
 * Returns a writable directory to store/find the N_m3u8DL-RE binary.
 * We use the app's persistent user data directory (app.getPath('userData')) 
 * which is always persistent and writable, even when running as a portable app.
 */
function getBinaryDir() {
    return app.getPath('userData');
}

ipcMain.handle('check-binary', () => {
    const binaryName = getBinaryName();
    const binaryPath = path.join(getBinaryDir(), binaryName);
    const hasBinary = fs.existsSync(binaryPath);

    // Also check for FFmpeg/FFprobe in system PATH
    let hasFfmpeg = false;
    let hasFfprobe = false;

    const ffmpegFallbackPaths = process.platform === 'win32' ? [
        'C:\\ffmpeg\\bin',
        'C:\\ffmpeg',
        path.join(app.getAppPath(), 'ffmpeg'),
        path.join(path.dirname(app.getPath('exe')), 'ffmpeg'),
    ] : [];

    function isFfmpegAvailable(name) {
        try {
            const checkCmd = process.platform === 'win32' ? 'where' : 'which';
            execSync(`${checkCmd} ${name}`, { stdio: 'ignore' });
            return true;
        } catch(e) {
            const ext = process.platform === 'win32' ? '.exe' : '';
            for (const dir of ffmpegFallbackPaths) {
                if (fs.existsSync(path.join(dir, `${name}${ext}`))) {
                    process.env.PATH = `${dir}${path.delimiter}${process.env.PATH}`;
                    return true;
                }
            }
            return false;
        }
    }

    hasFfmpeg = isFfmpegAvailable('ffmpeg');
    hasFfprobe = isFfmpegAvailable('ffprobe');

    return {
        hasBinary,
        binaryName,
        binaryPath,
        hasFfmpeg,
        hasFfprobe
    };
});

ipcMain.handle('download-binary', async () => {
    try {
        logToUI('Checking latest N_m3u8DL-RE release on GitHub...');
        const apiUrl = 'https://api.github.com/repos/nilaoda/N_m3u8DL-RE/releases/latest';
        const response = await fetch(apiUrl, {
            headers: { 'User-Agent': 'Amayori-Downloader' }
        });
        if (!response.ok) {
            throw new Error(`GitHub API returned status ${response.status}`);
        }
        const release = await response.json();
        
        const platform = process.platform;
        const arch = process.arch;
        
        let platformKey = '';
        if (platform === 'win32') platformKey = 'win';
        else if (platform === 'darwin') platformKey = 'osx';
        else if (platform === 'linux') platformKey = 'linux';
        
        let archKey = '';
        if (arch === 'x64') archKey = 'x64';
        else if (arch === 'arm64') archKey = 'arm64';
        
        if (!platformKey) {
            throw new Error(`Unsupported OS: ${platform}`);
        }
        
        // Match appropriate asset
        const asset = release.assets.find(a => {
            const name = a.name.toLowerCase();
            const matchesPlatform = name.includes(platformKey);
            let archOk = name.includes(archKey);
            if (arch === 'arm64' && !archOk) {
                archOk = name.includes('aarch64');
            }
            if (arch === 'x64' && !archOk) {
                archOk = name.includes('amd64');
            }
            return matchesPlatform && archOk;
        });
        
        if (!asset) {
            throw new Error(`Could not find suitable asset for OS=${platformKey} Arch=${archKey} in latest release.`);
        }
        
        const downloadUrl = asset.browser_download_url;
        const assetName = asset.name;
        const downloadPath = path.join(getBinaryDir(), assetName);
        
        logToUI(`Found asset: ${assetName}. Downloading...`);
        
        const res = await fetch(downloadUrl);
        if (!res.ok) throw new Error(`Download failed: ${res.statusText}`);
        
        const fileStream = fs.createWriteStream(downloadPath);
        const body = res.body;
        const reader = body.getReader();
        
        let loadedBytes = 0;
        const totalBytes = asset.size || 0;
        
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            loadedBytes += value.length;
            fileStream.write(Buffer.from(value));
            
            if (totalBytes > 0) {
                const percent = ((loadedBytes / totalBytes) * 100).toFixed(1);
                mainWindow.webContents.send('download-progress', {
                    id: 'binary-download',
                    status: 'Downloading binary...',
                    progress: parseFloat(percent),
                    speed: `${(loadedBytes / (1024 * 1024)).toFixed(1)} MB / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB`,
                    eta: ''
                });
            }
        }
        fileStream.end();
        
        await new Promise((resolve, reject) => {
            fileStream.on('finish', resolve);
            fileStream.on('error', reject);
        });
        
        logToUI('Download complete. Extracting files...');
        
        const extractDir = getBinaryDir();
        if (assetName.endsWith('.zip')) {
            const AdmZip = require('adm-zip');
            const zip = new AdmZip(downloadPath);
            zip.extractAllTo(extractDir, true);
        } else if (assetName.endsWith('.tar.gz') || assetName.endsWith('.tgz')) {
            const tar = require('tar');
            await tar.x({
                file: downloadPath,
                cwd: extractDir
            });
        }
        
        // Find binary
        const binaryName = getBinaryName();
        let foundPath = '';
        
        function searchForBinary(dir) {
            const files = fs.readdirSync(dir);
            for (const file of files) {
                const fullPath = path.join(dir, file);
                const stat = fs.statSync(fullPath);
                if (stat.isDirectory()) {
                    if (['node_modules', 'src', 'release', '.git', 'assets'].includes(file)) continue;
                    const nested = searchForBinary(fullPath);
                    if (nested) return nested;
                } else if (file === binaryName) {
                    return fullPath;
                }
            }
            return '';
        }
        
        foundPath = searchForBinary(extractDir);
        if (!foundPath) {
            throw new Error(`Could not find ${binaryName} inside extracted files.`);
        }
        
        const destPath = path.join(extractDir, binaryName);
        if (foundPath !== destPath) {
            if (fs.existsSync(destPath)) {
                fs.unlinkSync(destPath);
            }
            fs.renameSync(foundPath, destPath);
        }
        
        // Clean up archive
        fs.unlinkSync(downloadPath);
        
        // chmod on non-Windows
        if (platform !== 'win32') {
            fs.chmodSync(destPath, '755');
        }
        
        logToUI(`Binary setup successfully! Path: ${destPath}`);
        return { success: true };
    } catch(e) {
        logToUI(`Error downloading binary: ${e.message}`);
        console.error(e);
        return { success: false, error: e.message };
    }
});

// Helper to log logs to UI
function logToUI(msg) {
    if (mainWindow) {
        mainWindow.webContents.send('log-message', msg);
    }
    console.log(msg);
}

// 3. Embedded Login Flow
let loginWin = null;

// Known login/auth page patterns — if URL matches these, user is NOT yet logged in
const LOGIN_URL_PATTERNS = [
    /domestika\.org\/auth\//i,
    /domestika\.org\/[a-z-]+\/login/i,
    /domestika\.org\/[a-z-]+\/users\/sign_in/i,
    /domestika\.org\/[a-z-]+\/users\/password/i,
    /domestika\.org\/[a-z-]+\/sessions/i
];

function isLoginPage(url) {
    return LOGIN_URL_PATTERNS.some(pattern => pattern.test(url));
}

async function harvestDomestikaCookies() {
    const ses = session.defaultSession;
    // Query by URL to capture host-only cookies (no leading dot) on www.domestika.org
    // as well as domain cookies on .domestika.org
    const byUrl = await ses.cookies.get({ url: 'https://www.domestika.org' });
    const byDomain = await ses.cookies.get({ domain: 'domestika.org' });
    // Merge both lists, deduplicate by name
    const seen = new Set();
    const all = [];
    for (const c of [...byUrl, ...byDomain]) {
        if (!seen.has(c.name)) {
            seen.add(c.name);
            all.push(c);
        }
    }
    const session_ = all.find(c => c.name === '_domestika_session');
    const creds = all.find(c => c.name === '_credentials_');
    console.log('[Cookies] Harvested names:', all.map(c => c.name).join(', '));
    return { sessionCookie: session_ || null, credentialsCookie: creds || null, all };
}

async function tryCaptureCookiesAndClose(loginWin) {
    if (!loginWin || loginWin.isDestroyed()) return false;

    const { sessionCookie, credentialsCookie, all } = await harvestDomestikaCookies();

    // We need at least the session cookie to be authenticated
    if (!sessionCookie) return false;

    // Build cookies array for storage (include all domestika.org cookies)
    const relevantCookies = all
        .filter(c => c.name === '_domestika_session' || c.name === '_credentials_' || c.name.startsWith('_session'))
        .map(c => ({
            name: c.name,
            value: c.value,
            domain: c.domain || '.domestika.org'
        }));

    settings.cookies = relevantCookies.length > 0 ? relevantCookies : [
        { name: '_domestika_session', value: sessionCookie.value, domain: '.domestika.org' }
    ];
    settings._credentials_ = credentialsCookie ? credentialsCookie.value : '';
    saveSettings();

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('login-status', {
            loggedIn: true,
            message: credentialsCookie
                ? 'Successfully Authenticated! Full API access available.'
                : 'Session captured. Some features may require the credentials cookie.'
        });
    }
    if (!loginWin.isDestroyed()) loginWin.close();
    return true;
}

ipcMain.handle('start-login', async (event) => {
    if (loginWin && !loginWin.isDestroyed()) {
        loginWin.focus();
        return;
    }

    // Clear existing domestika session cookies before logging in fresh
    try {
        const ses = session.defaultSession;
        const existing = await ses.cookies.get({ domain: 'domestika.org' });
        for (const c of existing) {
            const cookieUrl = `https://${c.domain.replace(/^\./, '')}/`;
            await ses.cookies.remove(cookieUrl, c.name);
        }
    } catch (e) {
        console.warn('Could not clear old session cookies:', e.message);
    }

    loginWin = new BrowserWindow({
        width: 900,
        height: 750,
        parent: mainWindow,
        modal: false, // non-modal so user can interact freely
        show: false,
        title: 'Log in to Domestika',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            // Use same default session so we can read cookies
            session: session.defaultSession
        }
    });

    loginWin.loadURL('https://www.domestika.org/auth/login');
    loginWin.once('ready-to-show', () => {
        loginWin.show();
        logToUI('Login window opened. Please log in to Domestika...');
    });

    // Primary method: watch navigation events
    // When user navigates away from login pages to the main site, they're logged in
    loginWin.webContents.on('did-navigate', async (e, url) => {
        if (!loginWin || loginWin.isDestroyed()) return;
        console.log('[Login] Navigated to:', url);

        // If not on a login page and on the domestika domain, try to capture
        if (url.includes('domestika.org') && !isLoginPage(url)) {
            // Wait longer (3s) to let Domestika's JS set the _credentials_ cookie
            setTimeout(async () => {
                const captured = await tryCaptureCookiesAndClose(loginWin);
                if (captured) {
                    clearInterval(fallbackInterval);
                    logToUI('Login detected via navigation event.');
                }
            }, 3000);
        }
    });

    loginWin.webContents.on('did-navigate-in-page', async (e, url) => {
        if (!loginWin || loginWin.isDestroyed()) return;
        if (url.includes('domestika.org') && !isLoginPage(url)) {
            setTimeout(async () => {
                await tryCaptureCookiesAndClose(loginWin);
            }, 3000);
        }
    });

    // Fallback: poll every 3 seconds regardless
    const fallbackInterval = setInterval(async () => {
        if (!loginWin || loginWin.isDestroyed()) {
            clearInterval(fallbackInterval);
            return;
        }
        const currentUrl = loginWin.webContents.getURL();
        if (currentUrl.includes('domestika.org') && !isLoginPage(currentUrl)) {
            const captured = await tryCaptureCookiesAndClose(loginWin);
            if (captured) clearInterval(fallbackInterval);
        }
    }, 3000);

    loginWin.on('closed', () => {
        clearInterval(fallbackInterval);
        loginWin = null;
        logToUI('Login window closed.');
    });
});

ipcMain.handle('check-login', async () => {
    // Check live session cookies first
    const { sessionCookie } = await harvestDomestikaCookies();
    if (sessionCookie) {
        return { loggedIn: true };
    }
    // Fallback: check persisted settings
    const hasSession = settings.cookies && settings.cookies.some(c => c.name === '_domestika_session' && c.value);
    return { loggedIn: hasSession };
});

ipcMain.handle('logout', async () => {
    const ses = session.defaultSession;
    // Remove all domestika cookies
    try {
        const all = await ses.cookies.get({ domain: 'domestika.org' });
        for (const c of all) {
            const cookieUrl = `https://${c.domain.replace(/^\./, '')}/`;
            await ses.cookies.remove(cookieUrl, c.name);
        }
    } catch (e) {
        console.warn('Error clearing cookies:', e.message);
    }
    await ses.clearStorageData({ storages: ['localStorage', 'sessionStorage', 'indexedDB'] });
    settings.cookies = [];
    settings._credentials_ = '';
    saveSettings();
    return { success: true };
});

// Helper for cookies set
async function setCookiesOnSession(cookiesList) {
    const ses = session.defaultSession;
    for (const cookie of cookiesList) {
        const domain = cookie.domain || '.domestika.org';
        const url = `https://${domain.replace(/^\./, '')}`;
        await ses.cookies.set({
            url: url,
            name: cookie.name,
            value: cookie.value,
            domain: domain,
            path: cookie.path || '/'
        });
    }
}

async function fetchFromApi(apiUrl, acceptVersion, accessToken) {
    const response = await fetch(apiUrl, {
        method: 'GET',
        headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Accept': 'application/vnd.api+json',
            'Content-Type': 'application/vnd.api+json',
            'x-dmstk-accept-version': acceptVersion,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        }
    });
    if (!response.ok) {
        throw new Error(`API fetch failed with status: ${response.status}`);
    }
    return await response.json();
}

// 4. Course Scraper
// Reads the languages a video offers. Subtitles are listed in master.m3u8;
// audio tracks are not, so each subtitle language is probed as an audio playlist.
async function probeCourseLanguages(playbackURL) {
    const result = { subtitles: [], audios: [] };
    try {
        const m = /^(https?:\/\/[^?]*\/videos\/\d+\/\d+\/\d+\/[0-9a-f]{32}\/)([^?]*)(\?.*)?$/.exec(playbackURL);
        const master = await (await fetch(playbackURL)).text();
        const attr = (line, key) => { const r = new RegExp(`[:,]${key}="([^"]*)"`).exec(line); return r ? r[1] : null; };
        const listed = { SUBTITLES: [], AUDIO: [] };
        master.split('\n').forEach(line => {
            const t = /^#EXT-X-MEDIA:TYPE=(SUBTITLES|AUDIO)/.exec(line);
            const code = t && attr(line, 'LANGUAGE');
            if (code) listed[t[1]].push({ code, name: attr(line, 'NAME') || code });
        });
        result.subtitles = listed.SUBTITLES;
        if (listed.AUDIO.length) {
            // Newer playlists list their audio tracks directly
            result.audios = listed.AUDIO;
        } else if (m) {
            // Older ones don't: probe each subtitle language as an audio playlist
            const candidates = new Set(['es', 'es_la', ...result.subtitles.map(l => l.code)]);
            await Promise.all([...candidates].map(async (code) => {
                try {
                    const r = await fetch(`${m[1]}audios/${code}/playlist.m3u8${m[3] || ''}`);
                    if (r.ok) {
                        const sub = result.subtitles.find(l => l.code === code);
                        result.audios.push({ code, name: sub ? sub.name : code });
                    }
                } catch (e) { /* not available */ }
            }));
        }
        result.audios.sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) {
        logToUI(`Could not read available languages: ${e.message}`);
    }
    return result;
}

ipcMain.handle('fetch-course', async (event, courseUrl) => {
    logToUI(`Fetching course page: ${courseUrl}`);
    const tempWin = new BrowserWindow({
        show: false,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true
        }
    });

    try {
        // Apply settings cookies
        await setCookiesOnSession(settings.cookies);
        if (settings._credentials_) {
            const ses = session.defaultSession;
            await ses.cookies.set({
                url: 'https://www.domestika.org',
                name: '_credentials_',
                value: settings._credentials_,
                domain: '.domestika.org',
                path: '/'
            });
        }

        await tempWin.loadURL(courseUrl);

        // Some course pages render the unit list after load: wait for it (up to 10s)
        for (let t = 0; t < 20; t++) {
            const found = await tempWin.webContents.executeJavaScript(
                `document.querySelectorAll('.unit-item__title a, a[href*="/course/units/"], a[href*="/units/"]').length`
            ).catch(() => 0);
            if (found > 0) break;
            await new Promise(r => setTimeout(r, 500));
        }

        // Extract Title and Units from page DOM
        const courseData = await tempWin.webContents.executeJavaScript(`(() => {
            let ldJsonScripts = document.querySelectorAll('script[type="application/ld+json"]');
            let courseSchema = null;
            for (let script of ldJsonScripts) {
                try {
                    let parsed = JSON.parse(script.innerHTML.trim());
                    let candidates = Array.isArray(parsed) ? parsed : [parsed];
                    for (const entry of candidates) {
                        if (entry['@context'] && entry['@context'].includes('schema.org') && entry['@type'] === 'Course') {
                            courseSchema = entry;
                            break;
                        }
                    }
                } catch(e) {}
                if (courseSchema) break;
            }
            
            let title = '';
            if (courseSchema && courseSchema.name) {
                title = courseSchema.name.trim();
            } else {
                title = document.title.split('|')[0].trim();
            }
            
            let unitElements = document.querySelectorAll('h4.h2.unit-item__title a, h4.unit-item__title a');
            if (unitElements.length === 0) {
                unitElements = document.querySelectorAll('.unit-item__title a, a[href*="/course/units/"]');
            }
            
            let units = [];
            unitElements.forEach((el, index) => {
                units.push({
                    id: index,
                    title: el.innerText.trim(),
                    href: el.getAttribute('href')
                });
            });

            // Layout of Plus courses not redeemed yet: units only appear in the sidebar
            if (units.length === 0) {
                const sideUnits = document.querySelectorAll('li[class*="js_sidebar_course_unit_"] > a.item');
                sideUnits.forEach((el, index) => {
                    const titleEl = el.querySelector('.media-body');
                    units.push({
                        id: index,
                        title: (titleEl ? titleEl.innerText : el.innerText).trim(),
                        href: el.getAttribute('href')
                    });
                });
            }
            
            return {
                title,
                units
            };
        })()`);

        if (!courseData || !courseData.units || courseData.units.length === 0) {
            const diag = await tempWin.webContents.executeJavaScript(`(() => ({
                url: location.href,
                title: document.title,
                hasBuyButton: !!document.querySelector('a[href*="add_to_cart"], a[href*="one_click_checkout"]'),
                lessonLinks: document.querySelectorAll('a[href*="/lessons/"]').length
            }))()`).catch(() => null);
            try {
                const html = await tempWin.webContents.executeJavaScript('document.documentElement.outerHTML');
                const dumpPath = path.join(app.getPath('userData'), 'debug-course.html');
                fs.writeFileSync(dumpPath, html);
                logToUI(`Page HTML saved to: ${dumpPath}`);
            } catch (e) {}
            if (diag) {
                logToUI(`Page loaded: ${diag.url} | "${diag.title}" | buy button: ${diag.hasBuyButton} | lesson links: ${diag.lessonLinks}`);
            }
            if (diag && diag.hasBuyButton) {
                throw new Error("This course shows a purchase button: your logged-in account does not own it (or has no access). Check that it appears in your Domestika account and re-login if needed.");
            }
            throw new Error("Could not find any units. Ensure you are logged in and have access to this course.");
        }

        // Get Final Project ID if any
        let finalProjectId = null;
        const regexFinal = /courses\/(.*?)-*\/final_project/i;
        for (const unit of courseData.units) {
            const match = regexFinal.exec(unit.href);
            if (match) {
                finalProjectId = match[1].split('-')[0];
                break;
            }
        }

        // Remove final project unit from standard units list
        courseData.units = courseData.units.filter(unit => !regexFinal.test(unit.href));

        logToUI(`Scraped: "${courseData.title}". Fetching lessons for ${courseData.units.length} units...`);

        // Load each unit page to extract videos (from window.__INITIAL_PROPS__)
        const finalUnits = [];
        for (let i = 0; i < courseData.units.length; i++) {
            const unit = courseData.units[i];
            logToUI(`Fetching lessons from unit ${i+1}/${courseData.units.length}: ${unit.title}`);
            await tempWin.loadURL(unit.href);

            const unitDetails = await tempWin.webContents.executeJavaScript(`(() => {
                const data = window.__INITIAL_PROPS__;

                let sectionEl = document.querySelector('h2.h3.course-header-new__subtitle, h2.course-header-new__subtitle, .course-header-new__subtitle');
                let section = sectionEl ? sectionEl.innerText.trim() : 'General';
                
                let videos = [];
                if (data && data.videos && data.videos.length > 0) {
                    data.videos.forEach((v, index) => {
                        if (v.video && v.video.playbackURL) {
                            videos.push({
                                playbackURL: v.video.playbackURL,
                                title: v.video.title ? v.video.title.replaceAll('.', '').trim() : \`Lesson \${index + 1}\`
                            });
                        }
                    });
                }
                return { section, videos };
            })()`);
            finalUnits.push({
                index: i + 1,
                title: unit.title.replace(/[/\\?%*:|"<>]/g, '-'),
                section: unitDetails.section.replace(/[/\\?%*:|"<>]/g, '-'),
                videos: unitDetails.videos
            });
        }



        // Fetch Final Project video from API if credentials are available
        if (finalProjectId && settings._credentials_) {
            try {
                logToUI("Fetching final project video details...");
                const decodedCredentials = decodeURIComponent(settings._credentials_);
                const regexToken = /accessToken":"(.*?)"/;
                const match = regexToken.exec(decodedCredentials);
                
                if (match && match[1]) {
                    const accessToken = match[1];
                    const finalProjData = await fetchFromApi(`https://api.domestika.org/api/courses/${finalProjectId}/final-project?with_server_timing=true`, 'finalProject.v1', accessToken);
                    
                    if (finalProjData && finalProjData.data && finalProjData.data.relationships) {
                        const finalVideoRelation = finalProjData.data.relationships.video;
                        if (finalVideoRelation && finalVideoRelation.data && finalVideoRelation.data.id) {
                            const videoId = finalVideoRelation.data.id;
                            const videoData = await fetchFromApi(`https://api.domestika.org/api/videos/${videoId}?with_server_timing=true`, 'video.v1', accessToken);
                            if (videoData && videoData.data && videoData.data.attributes && videoData.data.attributes.playbackUrl) {
                                finalUnits.push({
                                    index: finalUnits.length + 1,
                                    title: 'Final Project',
                                    section: 'Final Project',
                                    videos: [
                                        {
                                            playbackURL: videoData.data.attributes.playbackUrl,
                                            title: 'Final Project'
                                        }
                                    ]
                                });
                                logToUI("Added Final Project video");
                            }
                        }
                    }
                }
            } catch (err) {
                logToUI(`Could not fetch final project video: ${err.message}`);
                console.error(err);
            }
        }

        let languages = { subtitles: [], audios: [] };
        const firstVideo = finalUnits.flatMap(u => u.videos).find(v => v.playbackURL);
        if (firstVideo) {
            languages = await probeCourseLanguages(firstVideo.playbackURL);
            logToUI(`Languages: audio [${languages.audios.map(l => l.code).join(', ')}], subtitles [${languages.subtitles.map(l => l.code).join(', ')}]`);
        }

        logToUI("Scraping completed!");
        return {
            success: true,
            course: {
                title: courseData.title.replace(/[/\\?%*:|"<>]/g, '-'),
                units: finalUnits,
                languages
            }
        };

    } catch (e) {
        logToUI(`Scraping failed: ${e.message}`);
        console.error(e);
        return { success: false, error: e.message };
    } finally {
        tempWin.close();
    }
});

// 5. Download Queue Controller
let activeProcesses = [];
let activeQueue = [];
let isDownloading = false;
let audioOnlyMode = false; // Download only the selected audio tracks (.m4a)
let audioLangsMode = ['es']; // Audio languages to download / mux

ipcMain.handle('start-download', async (event, params) => {
    if (isDownloading) {
        logToUI('A download process is already running.');
        return { success: false, error: 'Queue is already running.' };
    }

    const { courseTitle, lessons, subtitleLangs, transcode, useNvenc, concurrency, audioOnly, audioLangs } = params;
    audioOnlyMode = !!audioOnly;
    audioLangsMode = Array.isArray(audioLangs) ? audioLangs : ['es'];
    activeQueue = [...lessons]; // Array of { id, unitTitle, sectionTitle, videoTitle, playbackURL, index }
    isDownloading = true;
    activeProcesses = [];

    logToUI(`Starting downloads for: ${courseTitle} (${activeQueue.length} lessons)`);
    processQueue(courseTitle, subtitleLangs, transcode, useNvenc, concurrency);

    return { success: true };
});

ipcMain.handle('stop-download', () => {
    logToUI('Stopping active downloads...');
    isDownloading = false;
    activeQueue = [];
    
    // Terminate all running processes
    activeProcesses.forEach(proc => {
        try {
            proc.kill();
        } catch(e) {}
    });
    activeProcesses = [];
    
    logToUI('Downloads stopped.');
    return { success: true };
});

ipcMain.handle('redownload-lesson', async (event, params) => {
    // Redownload single file helper
    const { courseTitle, lesson, subtitleLangs, transcode, useNvenc, audioOnly, audioLangs } = params;
    if (!isDownloading) {
        audioOnlyMode = !!audioOnly;
        audioLangsMode = Array.isArray(audioLangs) ? audioLangs : ['es'];
    }
    logToUI(`Starting redownload for lesson: ${lesson.videoTitle}`);
    
    // Push single lesson to the queue
    activeQueue.push(lesson);
    if (!isDownloading) {
        isDownloading = true;
        processQueue(courseTitle, subtitleLangs, transcode, useNvenc, 1);
    }
    return { success: true };
});

async function processQueue(courseTitle, subtitleLangs, transcode, useNvenc, maxConcurrency) {
    const runningTasks = new Set();
    
    const runNextTask = async () => {
        if (!isDownloading || activeQueue.length === 0) {
            if (runningTasks.size === 0) {
                isDownloading = false;
                logToUI('All downloads in queue finished.');
                if (mainWindow) {
                    mainWindow.webContents.send('download-progress', { id: 'queue-finished', status: 'Finished' });
                }
            }
            return;
        }

        const task = activeQueue.shift();
        runningTasks.add(task);

        // Notify UI that task is starting
        if (mainWindow) {
            mainWindow.webContents.send('download-progress', {
                id: task.id,
                status: 'Starting...',
                progress: 0,
                speed: '',
                eta: ''
            });
        }

        try {
            await downloadTaskPromise(task, courseTitle, subtitleLangs, transcode, useNvenc);
            if (mainWindow) {
                mainWindow.webContents.send('download-progress', {
                    id: task.id,
                    status: 'Completed',
                    progress: 100,
                    speed: '',
                    eta: ''
                });
            }
        } catch (err) {
            logToUI(`Failed downloading lesson ${task.videoTitle}: ${err.message}`);
            if (mainWindow) {
                mainWindow.webContents.send('download-progress', {
                    id: task.id,
                    status: 'Failed',
                    progress: 0,
                    speed: '',
                    eta: ''
                });
            }
        } finally {
            runningTasks.delete(task);
            // Run next task
            runNextTask();
        }
    };

    // Spawn up to maxConcurrency parallel workers
    const limit = Math.min(maxConcurrency, activeQueue.length);
    for (let i = 0; i < limit; i++) {
        runNextTask();
    }
}

async function getFileCodec(filePath) {
    try {
        const cmd = `ffprobe -v error -select_streams v:0 -show_entries stream=codec_name -of default=noprint_wrappers=1:nokey=1 "${filePath}"`;
        const { stdout } = await execPromise(cmd);
        return stdout.trim();
    } catch (e) {
        return 'unknown';
    }
}

function downloadTaskPromise(task, courseTitle, subtitleLangs, transcode, useNvenc) {
    return new Promise((resolve, reject) => {
        const cleanCourse = courseTitle;
        const cleanSection = task.sectionTitle;
        const cleanUnit = task.unitTitle;
        
        // Save directory path
        const saveDir = path.join(settings.downloadFolder, cleanCourse, cleanSection, cleanUnit);
        
        if (!fs.existsSync(saveDir)) {
            fs.mkdirSync(saveDir, { recursive: true });
        }
        
        // N_m3u8DL-RE replaces these characters with '_' in file names; do the same
        // so the paths we build below match the files it writes.
        const saveName = `${task.index}_${task.videoTitle}`.replace(/[\\/:*?"<>|]/g, '_');
        
        const binaryName = getBinaryName();
        const binaryPath = path.join(getBinaryDir(), binaryName);
        
        if (!fs.existsSync(binaryPath)) {
            reject(new Error(`N_m3u8DL-RE binary not found at ${binaryPath}`));
            return;
        }

        // Domestika serves each audio track as its own playlist:
        // .../videos/000/043/088/<hash>/audios/es/playlist.m3u8?<ts>
        // (the master playlist declares an audio group but lists no tracks)
        const urlMatch = /^(https?:\/\/[^?]*\/videos\/\d+\/\d+\/\d+\/[0-9a-f]{32}\/)([^?]*)(\?.*)?$/.exec(task.playbackURL);
        const audioUrlFor = (lang) => urlMatch
            ? `${urlMatch[1]}audios/${lang}/playlist.m3u8${urlMatch[3] || ''}`
            : null;
        // No audio language selected = keep the video's original audio
        const audioLangs = audioLangsMode.slice();
        const canFetchAudio = !!urlMatch && audioLangs.length > 0;

        const baseArgs = (url, name) => [
            url,
            '--save-dir', saveDir,
            '--tmp-dir', saveDir,
            '--save-name', name
        ];

        // Runs N_m3u8DL-RE, mapping its 0-100% progress into [from, to]
        const runDownloader = (args, status, from, to) => new Promise((res, rej) => {
            const child = spawn(binaryPath, [...args, '--no-ansi-color'], { cwd: getBinaryDir() });
            activeProcesses.push(child);

            let progress = 0;
            let speed = '';
            let eta = '';
            let tail = '';

            const parseOutput = (data) => {
                const text = data.toString();
                tail = (tail + text).slice(-600);
                const percentMatch = /(\d+(?:\.\d+)?)%/.exec(text);
                if (percentMatch) progress = parseFloat(percentMatch[1]);
                const speedMatch = /(\d+(?:\.\d+)?\s*(?:MB\/s|KB\/s|Mbps|Kbps))/.exec(text);
                if (speedMatch) speed = speedMatch[1];
                const etaMatch = /ETA\s*([\d:hms]+)/i.exec(text);
                if (etaMatch) eta = etaMatch[1];

                if (mainWindow) {
                    mainWindow.webContents.send('download-progress', {
                        id: task.id,
                        status,
                        progress: from + (to - from) * progress / 100,
                        speed,
                        eta
                    });
                }
            };

            child.stdout.on('data', parseOutput);
            child.stderr.on('data', parseOutput);
            child.on('close', (code) => {
                activeProcesses = activeProcesses.filter(p => p !== child);
                if (code !== 0) rej(new Error(`N_m3u8DL-RE exited with code ${code}: ${tail.replace(/\s+/g, ' ').trim().slice(-300)}`));
                else res();
            });
            child.on('error', (err) => {
                activeProcesses = activeProcesses.filter(p => p !== child);
                rej(err);
            });
        });

        // N_m3u8DL-RE never overwrites: it writes "<name>.copy.<ext>" when a file exists.
        // Remove leftovers from earlier runs so the new download takes the expected name.
        const removeStale = (...names) => names.forEach(n => {
            const f = path.join(saveDir, n);
            if (fs.existsSync(f)) fs.unlinkSync(f);
        });

        // Downloads one audio language; if Castilian Spanish ('es') is missing for this
        // video, falls back to Latin American Spanish ('es_la') unless it was also selected.
        const downloadAudio = async (lang, name, status, from, to) => {
            try {
                await runDownloader(baseArgs(audioUrlFor(lang), name), status(lang), from, to);
                return lang;
            } catch (err) {
                if (lang === 'es' && !audioLangs.includes('es_la')) {
                    await runDownloader(baseArgs(audioUrlFor('es_la'), name), status('es_la'), from, to);
                    logToUI(`'es' audio not found for ${task.videoTitle}, using 'es_la'`);
                    return 'es_la';
                }
                throw err;
            }
        };

        (async () => {
            try {
                if (audioOnlyMode) {
                    removeStale(`${saveName}.m4a`, ...audioLangs.map(l => `${saveName}.${l}.m4a`));
                    // Selected audio tracks only (.m4a, one file per language)
                    const onlyLangs = audioLangs.length ? audioLangs : ['es'];
                    for (let i = 0; i < onlyLangs.length; i++) {
                        const lang = onlyLangs[i];
                        const from = 100 * i / onlyLangs.length;
                        const to = 100 * (i + 1) / onlyLangs.length;
                        const name = onlyLangs.length > 1 ? `${saveName}.${lang}` : saveName;
                        if (urlMatch) {
                            await downloadAudio(lang, name, l => `Downloading audio (${l})...`, from, to);
                        } else {
                            const args = baseArgs(task.playbackURL, name);
                            args.push('-dv', 'for=all', '-sa', `lang="${lang}":for=best`);
                            await runDownloader(args, `Downloading audio (${lang})...`, from, to);
                        }
                    }
                    resolve();
                    return;
                }

                // Video (+ subtitles)
                removeStale(`${saveName}.mp4`, `${saveName}.mux.mp4`, ...audioLangs.map(l => `${saveName}.${l}-audio.m4a`));
                const args = [...baseArgs(task.playbackURL, saveName), '-sv', 'res="1080*":for=best'];
                if (!urlMatch && audioLangs.length) args.push('-sa', `lang="${audioLangs.join('|')}":for=best`);
                if (subtitleLangs && subtitleLangs.length > 0) {
                    args.push('--auto-subtitle-fix', '--sub-format', 'SRT');
                    args.push('--select-subtitle', subtitleLangs.includes('all')
                        ? 'all'
                        : `lang=${subtitleLangs.join('|')}:for=all`);
                }
                await runDownloader(args, 'Downloading video...', 0, canFetchAudio ? 70 : 100);

                // Selected audio tracks, muxed into the video (replacing the original audio)
                if (canFetchAudio) {
                    const videoFile = path.join(saveDir, `${saveName}.mp4`);
                    const muxFile = path.join(saveDir, `${saveName}.mux.mp4`);
                    const audioFiles = [];
                    try {
                        for (let i = 0; i < audioLangs.length; i++) {
                            const lang = audioLangs[i];
                            const audioName = `${saveName}.${lang}-audio`;
                            const from = 70 + 25 * i / audioLangs.length;
                            const to = 70 + 25 * (i + 1) / audioLangs.length;
                            try {
                                const usedLang = await downloadAudio(lang, audioName, l => `Downloading audio (${l})...`, from, to);
                                audioFiles.push({ lang: usedLang, file: path.join(saveDir, `${audioName}.m4a`) });
                            } catch (langErr) {
                                logToUI(`Audio '${lang}' unavailable for ${task.videoTitle}: ${langErr.message}`);
                            }
                        }
                        if (audioFiles.length === 0) throw new Error('no audio track could be downloaded');
                        if (mainWindow) {
                            mainWindow.webContents.send('download-progress', {
                                id: task.id, status: 'Muxing audio...', progress: 96, speed: '', eta: ''
                            });
                        }
                        const ffArgs = ['-y', '-i', videoFile];
                        audioFiles.forEach(a => ffArgs.push('-i', a.file));
                        ffArgs.push('-map', '0:v:0');
                        audioFiles.forEach((a, i) => ffArgs.push('-map', `${i + 1}:a:0`));
                        ffArgs.push('-c', 'copy');
                        audioFiles.forEach((a, i) => ffArgs.push(`-metadata:s:a:${i}`, `language=${a.lang.slice(0, 2)}`));
                        ffArgs.push('-disposition:a:0', 'default', muxFile);
                        await execFilePromise('ffmpeg', ffArgs);
                        fs.unlinkSync(videoFile);
                        fs.renameSync(muxFile, videoFile);
                        logToUI(`Audio (${audioFiles.map(a => a.lang).join(', ')}) added to ${task.videoTitle}`);
                    } catch (audioErr) {
                        logToUI(`Could not add audio to ${task.videoTitle}: ${audioErr.message} (kept original audio)`);
                        if (fs.existsSync(muxFile)) fs.unlinkSync(muxFile);
                    } finally {
                        audioFiles.forEach(a => { if (fs.existsSync(a.file)) fs.unlinkSync(a.file); });
                    }
                }
            } catch (err) {
                reject(err);
                return;
            }

            // Perform transcoding if requested
            if (transcode && !audioOnlyMode) {
                try {
                    if (mainWindow) {
                        mainWindow.webContents.send('download-progress', {
                            id: task.id,
                            status: 'Transcoding (H.265)...',
                            progress: 99,
                            speed: '',
                            eta: ''
                        });
                    }

                    const downloadedFile = path.join(saveDir, `${saveName}.mp4`);
                    const tempOutput = path.join(saveDir, `${saveName}_hevc.mp4`);

                    if (fs.existsSync(downloadedFile)) {
                        const codec = await getFileCodec(downloadedFile);
                        if (codec !== 'hevc' && codec !== 'h265') {
                            const encoder = useNvenc ? 'hevc_nvenc' : 'libx265';
                            const encoderParams = useNvenc 
                                ? '-preset p7 -tune hq -rc vbr -cq 23 -b:v 0' 
                                : '-preset medium -crf 23';
                                
                            const transcodeCmd = `ffmpeg -y -i "${downloadedFile}" -c:v ${encoder} ${encoderParams} -c:a copy -c:s copy "${tempOutput}"`;
                            await execPromise(transcodeCmd);
                            
                            fs.unlinkSync(downloadedFile);
                            fs.renameSync(tempOutput, downloadedFile);
                            logToUI(`Transcode successful for ${task.videoTitle}`);
                        } else {
                            logToUI(`Skipped transcode: ${task.videoTitle} is already HEVC.`);
                        }
                    }
                } catch (transcodeErr) {
                    logToUI(`Transcoding failed for ${task.videoTitle}: ${transcodeErr.message}`);
                    // Resolve anyway as the file is downloaded successfully
                }
            }

            resolve();
        })();
    });
}

// 6. Library Explorer IPC Handler
ipcMain.handle('scan-library', () => {
    const rootDir = settings.downloadFolder;
    if (!fs.existsSync(rootDir)) {
        return [];
    }

    const courses = [];
    try {
        const courseFolders = fs.readdirSync(rootDir);
        for (const courseName of courseFolders) {
            const coursePath = path.join(rootDir, courseName);
            if (!fs.statSync(coursePath).isDirectory()) continue;

            const course = {
                title: courseName,
                path: coursePath,
                sections: []
            };

            const sectionFolders = fs.readdirSync(coursePath);
            for (const sectionName of sectionFolders) {
                const sectionPath = path.join(coursePath, sectionName);
                if (!fs.statSync(sectionPath).isDirectory()) continue;

                const section = {
                    title: sectionName,
                    path: sectionPath,
                    units: []
                };

                const unitFolders = fs.readdirSync(sectionPath);
                for (const unitName of unitFolders) {
                    const unitPath = path.join(sectionPath, unitName);
                    if (!fs.statSync(unitPath).isDirectory()) continue;

                    const unit = {
                        title: unitName,
                        path: unitPath,
                        files: []
                    };

                    const files = fs.readdirSync(unitPath);
                    for (const fileName of files) {
                        const filePath = path.join(unitPath, fileName);
                        const stat = fs.statSync(filePath);
                        if (stat.isFile()) {
                            unit.files.push({
                                name: fileName,
                                path: filePath,
                                sizeBytes: stat.size
                            });
                        }
                    }

                    if (unit.files.length > 0) {
                        section.units.push(unit);
                    }
                }

                if (section.units.length > 0) {
                    course.sections.push(section);
                }
            }

            if (course.sections.length > 0) {
                courses.push(course);
            }
        }
    } catch (e) {
        console.error('Library scan error:', e);
    }
    return courses;
});

ipcMain.handle('open-path', async (event, targetPath) => {
    if (fs.existsSync(targetPath)) {
        await shell.openPath(targetPath);
        return { success: true };
    }
    return { success: false, error: 'Path does not exist.' };
});
