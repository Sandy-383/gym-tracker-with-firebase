let currentDay = 1;
let currentExerciseForLogging = null;
let repsChart = null;
let weightChart = null;

// ==================== WORKOUT IMAGERY ====================
// Centralized here so a muscle group's photo can be swapped from one place.
// Keyed by muscle group, not by day number: the image for a given day comes
// from what that day's exercises actually are (see inferMuscleGroup below),
// so editing the plan changes the photo automatically — nothing to update
// in a second place. All photos: Unsplash License (free, no attribution
// required).
const MUSCLE_GROUP_IMAGES = {
    chest:     'https://images.unsplash.com/photo-1534368959876-26bf04f2c947?q=80&w=1200&auto=format&fit=crop',
    back:      'https://images.unsplash.com/photo-1605296867424-35fc25c9212a?q=80&w=1200&auto=format&fit=crop',
    legs:      'https://images.unsplash.com/photo-1709315859957-3b3583bf364c?q=80&w=1200&auto=format&fit=crop',
    shoulders: 'https://images.unsplash.com/photo-1554344728-77cf90d9ed26?q=80&w=1200&auto=format&fit=crop',
    arms:      'https://images.unsplash.com/photo-1581009146145-b5ef050c2e1e?q=80&w=1200&auto=format&fit=crop',
    cardio:    'https://images.unsplash.com/photo-1723117417817-a122a6d202d5?q=80&w=1200&auto=format&fit=crop',
    rest:      'https://images.unsplash.com/photo-1637430308606-86576d8fef3c?q=80&w=1200&auto=format&fit=crop'
};

// Keyword -> muscle group, checked as a case-insensitive substring against
// each planned exercise's name. Deliberately no bare "press" (chest/shoulder/
// leg press all collide on it) — compound terms only where a word is ambiguous
// alone.
const MUSCLE_GROUP_KEYWORDS = [
    ['chest', ['bench', 'chest', 'pec', 'fly', 'flye', 'push-up', 'pushup', 'dip']],
    ['back', ['row', 'pulldown', 'pull-up', 'pullup', 'lat pull', 'lat-pull', 'deadlift', 'shrug']],
    ['legs', ['squat', 'leg', 'lunge', 'calf', 'hamstring', 'quad', 'glute', 'hip thrust']],
    ['shoulders', ['shoulder', 'overhead press', 'ohp', 'lateral raise', 'delt', 'military press', 'arnold press', 'front raise']],
    ['arms', ['curl', 'tricep', 'bicep', 'skull crusher', 'kickback']],
    ['cardio', ['run', 'sprint', 'bike', 'cycling', 'treadmill', 'cardio', 'hiit', 'jump rope', 'elliptical', 'rowing machine', 'row machine']]
];

// Word-boundary match for single words (so "run" doesn't fire on "trUNk
// rotation"); plain substring match for multi-word/hyphenated phrases,
// which are already specific enough not to collide.
function nameHasKeyword(name, keyword) {
    if (keyword.indexOf(' ') !== -1 || keyword.indexOf('-') !== -1) {
        return name.indexOf(keyword) !== -1;
    }
    return new RegExp('\\b' + keyword.trim() + '\\b').test(name);
}

// Real, derived from the day's actual planned exercises — never a fixed
// day-number lookup. Majority vote across the day's exercise names; empty
// or unrecognised days fall back to a neutral "rest" image.
function inferMuscleGroup(exercises) {
    if (!exercises || !exercises.length) return 'rest';

    const tally = {};
    exercises.forEach(ex => {
        const name = String((ex && ex.name) || '').toLowerCase();
        const hit = MUSCLE_GROUP_KEYWORDS.find(([, keywords]) => keywords.some(kw => nameHasKeyword(name, kw)));
        if (hit) tally[hit[0]] = (tally[hit[0]] || 0) + 1;
    });

    const groups = Object.keys(tally);
    if (!groups.length) return 'rest';
    groups.sort((a, b) => tally[b] - tally[a]);
    return groups[0];
}

function imageForMuscleGroup(group) {
    return MUSCLE_GROUP_IMAGES[group] || MUSCLE_GROUP_IMAGES.rest;
}

// ==================== FIREBASE / SESSION STATE ====================

const fb = window.gymFirebase || { ready: false, error: 'config-missing', db: null, auth: null };

let currentUser = null;      // firebase.User once signed in
let userRef = null;          // db.ref('gymTracker/users/<uid>')
let dataBound = false;       // a value listener is attached
let firstSnapshot = false;   // server state has arrived at least once
let legacyChecked = false;   // pre-auth local data already offered for import
let onboardingChecked = false;   // first-run starter plan already considered this sign-in

const LEGACY_STORAGE_KEY = 'gymTrackerData';
const BOOT_TIMEOUT_MS = 9000;

// ==================== APP UPDATE CHECK (native Android only) ====================
// The web/PWA build already self-updates via the service worker (sw.js); the
// sideloaded Android APK has no store, so it checks a small Firebase node instead.
// `window.androidBridge` is injected directly by Capacitor's native Android code
// (unconditionally, with no plugin needed), so it's a reliable native-vs-web check.
// Fallback only: the update check asks the installed APK for its real versionCode,
// because with live updates this file can be newer than the APK running it.
const APP_VERSION_CODE = 7; // Keep in sync with android/app/build.gradle's versionCode.
const UPDATE_DISMISSED_KEY = 'gymTrackerUpdateDismissed';
let pendingUpdate = null; // { apkUrl, versionCode }

function isNativeAndroidApp() {
    return typeof window.androidBridge !== 'undefined';
}

// ==================== NATIVE SHELL ====================
// Everything in here only does anything inside the Android APK. Capacitor
// registers its plugins onto window.Capacitor.Plugins from the native side, so
// they are reachable without a bundler or any import — which matters because
// this project deliberately has no build step for the web app.

function capPlugin(name) {
    const cap = window.Capacitor;
    return (cap && cap.Plugins && cap.Plugins[name]) || null;
}

// ==================== IN-APP DIALOGS ====================
// One themed dialog for everything the browser's alert/confirm/prompt did, so
// the app never shows a grey browser box. Each call returns a Promise:
//   uiAlert   -> resolves when dismissed
//   uiConfirm -> true / false
//   uiPrompt  -> the text, or null when cancelled
let dialogResolve = null;

function uiDialog(opts) {
    const o = Object.assign({ title: '', message: '', okLabel: 'OK', cancelLabel: 'Cancel', danger: false, input: null, alertOnly: false }, opts);
    const root = document.getElementById('appDialog');
    if (!root) return Promise.resolve(o.input ? null : o.alertOnly ? undefined : false);
    if (dialogResolve) closeDialog(o.input ? null : false);   // never stack two

    const okBtn = document.getElementById('appDialogOk');
    const cancelBtn = document.getElementById('appDialogCancel');
    const field = document.getElementById('appDialogField');
    const input = document.getElementById('appDialogInput');

    setText('appDialogTitle', o.title);
    setText('appDialogMessage', o.message);
    document.getElementById('appDialogMessage').hidden = !o.message;
    okBtn.textContent = o.okLabel;
    okBtn.className = 'btn ' + (o.danger ? 'btn-danger' : 'btn-primary');
    cancelBtn.textContent = o.cancelLabel;
    cancelBtn.hidden = o.alertOnly;
    field.hidden = !o.input;
    if (o.input) {
        setText('appDialogLabel', o.input.label || '');
        input.value = o.input.value || '';
        input.placeholder = o.input.placeholder || '';
        input.type = o.input.type || 'text';
        input.autocomplete = o.input.autocomplete || 'off';
        if (o.input.maxLength) input.maxLength = o.input.maxLength; else input.removeAttribute('maxlength');
    }

    root.hidden = false;
    root.dataset.kind = o.input ? 'prompt' : o.alertOnly ? 'alert' : 'confirm';
    setTimeout(() => (o.input ? input : okBtn).focus(), 30);
    return new Promise(resolve => { dialogResolve = resolve; });
}

function closeDialog(result) {
    const root = document.getElementById('appDialog');
    if (root) root.hidden = true;
    const resolve = dialogResolve;
    dialogResolve = null;
    if (resolve) resolve(result);
}

function cancelDialog() {
    const kind = document.getElementById('appDialog').dataset.kind;
    closeDialog(kind === 'prompt' ? null : kind === 'alert' ? undefined : false);
}

function uiAlert(title, message, okLabel) {
    return uiDialog({ title, message, okLabel: okLabel || 'OK', alertOnly: true });
}
function uiConfirm(opts) { return uiDialog(opts); }
function uiPrompt(opts) { return uiDialog(opts); }

function wireDialog() {
    const root = document.getElementById('appDialog');
    if (!root) return;
    root.querySelector('form').addEventListener('submit', e => {
        e.preventDefault();
        const kind = root.dataset.kind;
        closeDialog(kind === 'prompt' ? document.getElementById('appDialogInput').value : kind === 'alert' ? undefined : true);
    });
    document.getElementById('appDialogCancel').addEventListener('click', cancelDialog);
    root.addEventListener('click', e => { if (e.target === root) cancelDialog(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !root.hidden) cancelDialog(); });
}

let toastTimer = null;
function showToast(message, ms) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms || 2000);
}

// Android's back button is the single loudest "this is a web page" tell: with
// no handler, Capacitor closes the app from whatever screen you are on. Real
// apps unwind the stack instead — dismiss what is on top, then walk back to
// Home, and only leave from Home.
function wireHardwareBack() {
    const CapApp = capPlugin('App');
    if (!CapApp || !CapApp.addListener) return;

    let lastBackPress = 0;

    CapApp.addListener('backButton', () => {
        // Most-nested surface first.
        const appDialog = document.getElementById('appDialog');
        if (appDialog && !appDialog.hidden) { cancelDialog(); return; }

        const calPopover = document.getElementById('calPopover');
        if (calPopover && !calPopover.hidden) { closeCalendar(false); return; }

        const updateSheet = document.getElementById('updateSheet');
        if (updateSheet && !updateSheet.hidden) { dismissAppUpdate(); return; }

        const addSheet = document.getElementById('addExerciseSheet');
        if (addSheet && !addSheet.hidden) { closeAddExerciseSheet(); return; }

        const onboardSheet = document.getElementById('onboardSheet');
        if (onboardSheet && !onboardSheet.hidden) { closeOnboarding(); return; }

        const logForm = document.getElementById('logForm');
        if (logForm && !logForm.hidden) {
            closeLogForm();
            return;
        }

        const active = document.querySelector('.tab-content.active');
        if (active && active.id !== 'home') { switchTab('home'); return; }

        // On Home, require a deliberate second press. Losing an in-progress
        // session to a mistimed thumb is worse than one extra tap.
        const now = Date.now();
        if (now - lastBackPress < 2000) {
            if (CapApp.exitApp) CapApp.exitApp();
            return;
        }
        lastBackPress = now;
        showToast('Press back again to exit');
    });
}

function wireNativeShell() {
    if (!isNativeAndroidApp()) return;

    // Drives the WebView-default suppressions in styles.css.
    document.documentElement.classList.add('is-native');

    // Light icons in the status bar, to sit on the navy topbar. Style only:
    // under the edge-to-edge behaviour that targetSdk 36 opts into, the page
    // paints behind the bar and setBackgroundColor is a no-op, so the topbar's
    // own navy is what shows through.
    const StatusBar = capPlugin('StatusBar');
    if (StatusBar && StatusBar.setStyle) {
        StatusBar.setStyle({ style: 'DARK' }).catch(() => {});
    }

    wireHardwareBack();

    // Tell the live updater this version of the screens started fine. If a
    // downloaded update never gets this far, the plugin rolls back to the last
    // version that did.
    const Updater = capPlugin('CapacitorUpdater');
    if (Updater && Updater.notifyAppReady) Updater.notifyAppReady().catch(() => {});
    checkLiveUpdate();

    // Coming back to the app after time in the background re-checks for an
    // update, so a cold start is not the only moment the prompt can appear.
    const CapApp = capPlugin('App');
    if (CapApp && CapApp.addListener) {
        CapApp.addListener('resume', () => {
            checkForAppUpdate();
            checkLiveUpdate();
        });
    }
}

// ==================== LIVE UPDATES (native Android only) ====================
// Changes to the screens (HTML/CSS/JS) reach installed apps without a reinstall:
// the website deploy publishes live/manifest.json plus a zip of the web files
// (scripts/build-live-update.js). The app downloads a newer zip in the
// background and switches to it the next time it is put away or reopened —
// no prompt, no Chrome, nothing left in Downloads.
//
// A bundle is only used if it was built for this exact native shell
// (manifest.native === the APK's versionCode). After a native change the
// versionCode goes up, older shells skip the live update and get the normal
// APK update prompt instead.
const LIVE_MANIFEST_URL = 'https://sandy-383.github.io/gym-tracker-with-firebase/live/manifest.json';
let liveUpdateRunning = false;

async function checkLiveUpdate() {
    const Updater = capPlugin('CapacitorUpdater');
    const CapApp = capPlugin('App');
    if (!Updater || !CapApp || liveUpdateRunning || !navigator.onLine) return;
    liveUpdateRunning = true;
    try {
        const [appInfo, running, manifest] = await Promise.all([
            CapApp.getInfo(),
            fetch('web-version.json', { cache: 'no-store' }).then(r => (r.ok ? r.json() : {})).catch(() => ({})),
            fetch(LIVE_MANIFEST_URL + '?t=' + Date.now(), { cache: 'no-store' }).then(r => (r.ok ? r.json() : null))
        ]);
        if (!manifest || !manifest.version || !manifest.url) return 'current';
        if (String(manifest.native) !== String(appInfo.build)) return 'current';   // built for a different shell
        if (running && running.version === manifest.version) return 'current';     // already on it

        // Downloaded on an earlier check but not switched to yet?
        const listed = await Updater.list().catch(() => ({ bundles: [] }));
        let bundle = (listed.bundles || []).find(b => b.version === manifest.version && b.status !== 'error' && b.status !== 'deleted');
        if (!bundle) {
            bundle = await Updater.download({
                url: new URL(manifest.url, LIVE_MANIFEST_URL).href,
                version: manifest.version,
                checksum: manifest.checksum
            });
        }
        await Updater.next({ id: bundle.id });
        console.info('[live-update] ' + manifest.version + ' ready; applies when the app is reopened');
        return 'ready';
    } catch (err) {
        console.warn('[live-update] skipped:', err && (err.message || err));
        return 'error';
    } finally {
        liveUpdateRunning = false;
    }
}

// Resolves true when the update sheet is (or already was) showing. A manual
// check from Settings ignores an earlier "Later" so the user can always get it.
function checkForAppUpdate(opts) {
    const manual = !!(opts && opts.manual);
    if (!isNativeAndroidApp() || !fb.ready) return Promise.resolve(false);
    const openSheet = document.getElementById('updateSheet');
    if (openSheet && !openSheet.hidden) return Promise.resolve(true); // already showing

    const CapApp = capPlugin('App');
    const installedBuild = CapApp && CapApp.getInfo
        ? CapApp.getInfo().then(i => parseInt(i.build, 10) || APP_VERSION_CODE).catch(() => APP_VERSION_CODE)
        : Promise.resolve(APP_VERSION_CODE);

    return Promise.all([fb.db.ref('gymTracker/appVersion').once('value'), installedBuild]).then(([snap, installed]) => {
        const info = snap.val();
        if (!info || !info.latestVersionCode || !info.apkUrl) return false;
        if (info.latestVersionCode <= installed) return false;

        const dismissed = Number(localStorage.getItem(UPDATE_DISMISSED_KEY) || 0);
        if (!manual && dismissed >= info.latestVersionCode) return false;

        pendingUpdate = { apkUrl: info.apkUrl, versionCode: info.latestVersionCode };
        openUpdateSheet(info);
        return true;
    }).catch(err => {
        console.warn('[update-check] could not read gymTracker/appVersion', err);
        if (manual) throw err;
        return false;
    });
}

async function manualUpdateCheck() {
    busy('checkUpdatesBtn', true, 'Checking…');
    try {
        if (await checkForAppUpdate({ manual: true })) return;
        const live = await checkLiveUpdate();
        if (live === 'ready') {
            uiAlert('Update downloaded', 'It will be used the next time you open the app.');
        } else if (live === 'error' || !navigator.onLine) {
            uiAlert("Couldn't check for updates", 'Check your connection and try again.');
        } else {
            showToast("You're on the latest version");
        }
    } catch (err) {
        uiAlert("Couldn't check for updates", 'Check your connection and try again.');
    } finally {
        busy('checkUpdatesBtn', false, 'Check now');
    }
}

// ==================== THEME ====================
// A per-device choice (System / Light / Dark). index.html applies it before
// first paint with the same rule; this keeps it live afterwards.
const THEME_KEY = 'gymTrackerTheme';
const darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

function themeChoice() {
    let v = null;
    try { v = localStorage.getItem(THEME_KEY); } catch (e) { /* storage blocked */ }
    return v === 'light' || v === 'dark' ? v : 'system';
}

function applyTheme() {
    const choice = themeChoice();
    const dark = choice === 'dark' || (choice === 'system' && !!(darkQuery && darkQuery.matches));
    const next = dark ? 'dark' : 'light';
    const changed = document.documentElement.getAttribute('data-theme') !== next;
    document.documentElement.setAttribute('data-theme', next);
    document.querySelectorAll('[data-theme-choice]').forEach(btn => {
        const on = btn.dataset.themeChoice === choice;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    // Chart colours are read from the CSS variables when a chart is built.
    if (changed && typeof Chart !== 'undefined') {
        initChartDefaults();
        if (currentUser && document.getElementById('exerciseSelect')) updateCharts();
    }
}

function wireTheme() {
    document.querySelectorAll('[data-theme-choice]').forEach(btn => btn.addEventListener('click', () => {
        try { localStorage.setItem(THEME_KEY, btn.dataset.themeChoice); } catch (e) { /* storage blocked */ }
        applyTheme();
    }));
    if (darkQuery) {
        const onChange = () => { if (themeChoice() === 'system') applyTheme(); };
        if (darkQuery.addEventListener) darkQuery.addEventListener('change', onChange);
        else if (darkQuery.addListener) darkQuery.addListener(onChange);
        // Safety net: some WebViews only update the media query, without the
        // event, when the phone flips dark mode while the app is backgrounded.
        document.addEventListener('visibilitychange', () => { if (!document.hidden) onChange(); });
    }
    applyTheme();
}

// ==================== UNITS SETTING ====================
// Synced with the account (settings/units), so every device shows the same unit.
let lastRenderedUnit = 'kg';
function renderUnitLabels() {
    const unit = weightUnit();
    // Body weight fields hold converted numbers: refresh them only when the
    // unit actually changed, so a data sync never clobbers typing in progress.
    if (unit !== lastRenderedUnit) { lastRenderedUnit = unit; loadProfileStats(); }
    setText('setUnitHead', unit);
    setText('weightChartTitle', `Weight per session (${unit})`);
    setText('profWeightUnit', unit);
    setText('profTargetUnit', unit);
    document.querySelectorAll('[data-unit-choice]').forEach(btn => {
        const on = btn.dataset.unitChoice === unit;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
}

function setWeightUnit(unit) {
    if (unit !== 'kg' && unit !== 'lb') return;
    if (weightUnit() === unit) return;
    // An open log form holds numbers typed in the old unit; fold it rather
    // than silently reinterpret them.
    if (currentExerciseForLogging) closeLogForm();
    if (!cachedData.settings) cachedData.settings = {};
    cachedData.settings.units = unit;
    writeCache();
    pushUpdate({ 'settings/units': unit });
    renderUnitLabels();
    updateCharts();   // chart, axis and history table
    showToast(unit === 'lb' ? 'Weights now shown in pounds' : 'Weights now shown in kilograms');
}

function wireUnits() {
    document.querySelectorAll('[data-unit-choice]').forEach(btn =>
        btn.addEventListener('click', () => setWeightUnit(btn.dataset.unitChoice)));
    renderUnitLabels();
}

// ==================== SETTINGS / ABOUT ====================
// Left empty until there is a real support inbox; the row stays hidden.
const SUPPORT_EMAIL = '';

function wireSettings() {
    const native = isNativeAndroidApp();

    const updateRow = document.getElementById('appUpdateRow');
    if (updateRow) updateRow.hidden = !native;
    const checkBtn = document.getElementById('checkUpdatesBtn');
    if (checkBtn) checkBtn.addEventListener('click', manualUpdateCheck);

    const support = document.getElementById('supportLink');
    if (support && SUPPORT_EMAIL) {
        support.href = 'mailto:' + SUPPORT_EMAIL + '?subject=' + encodeURIComponent('Gym Tracker help');
        setText('supportEmailText', SUPPORT_EMAIL);
        support.hidden = false;
    }

    // Inside the APK, an external page has to leave the WebView for the system
    // browser; navigating to it is what triggers Capacitor's hand-off.
    if (native) {
        document.querySelectorAll('a.settings-link[target="_blank"]').forEach(a => {
            a.addEventListener('click', e => { e.preventDefault(); window.location.href = a.href; });
        });
    }

    renderAppVersion();
}

// web-version.json only exists in the app build (scripts/build-www.js), so the
// website just says "Web app" instead of requesting a file it doesn't have.
async function renderAppVersion() {
    const CapApp = capPlugin('App');
    if (!isNativeAndroidApp() || !CapApp || !CapApp.getInfo) {
        setText('appVersionText', 'Web app');
        return;
    }
    const web = await fetch('web-version.json', { cache: 'no-store' })
        .then(r => (r.ok ? r.json() : null)).catch(() => null);
    const screens = web && web.version ? ' · screens ' + String(web.version).slice(0, 7) : '';
    try {
        const info = await CapApp.getInfo();
        setText('appVersionText', `${info.version} (build ${info.build})${screens}`);
    } catch (e) {
        setText('appVersionText', 'App' + screens);
    }
}

function openUpdateSheet(info) {
    const sheet = document.getElementById('updateSheet');
    if (!sheet) return;
    setText('updateSheetVersion', info.latestVersionName ? `Version ${info.latestVersionName}` : 'A new version is ready');
    setText('updateSheetChangelog', info.changelog || 'Bug fixes and improvements.');
    sheet.hidden = false;
    document.addEventListener('keydown', handleUpdateSheetKeydown);
}

function closeUpdateSheet() {
    const sheet = document.getElementById('updateSheet');
    if (sheet) sheet.hidden = true;
    document.removeEventListener('keydown', handleUpdateSheetKeydown);
}

function handleUpdateSheetKeydown(e) {
    if (e.key === 'Escape') dismissAppUpdate();
}

function confirmAppUpdate() {
    // No @capacitor/browser plugin needed: Capacitor's native WebViewClient already
    // hands off any external-origin URL to the system browser via an ACTION_VIEW intent.
    if (pendingUpdate) window.location.href = pendingUpdate.apkUrl;
    closeUpdateSheet();
}

function dismissAppUpdate() {
    if (pendingUpdate) localStorage.setItem(UPDATE_DISMISSED_KEY, String(pendingUpdate.versionCode));
    closeUpdateSheet();
}

// ==================== BOOT ====================

document.addEventListener('DOMContentLoaded', () => {
    // Everything here is data-independent, so it is safe before sign-in.
    wireDialog();
    wireAuthUI();
    wireDashboardInputs();
    wireSheetUI();
    wireNativeShell();   // no-op on the web build
    wireSettings();
    wireTheme();
    wireUnits();
    wireLibrary();
    wireOnboarding();
    setupSetsLogUI();
    initChartDefaults();
    setTodayDate();

    if (!fb.ready) {
        setText('gateErrorDetail', fb.error === 'sdk-missing'
            ? 'The Firebase SDK could not be downloaded. Check your connection or any content blocker, then reload.'
            : 'Firebase failed to start (' + fb.error + '). Check firebase-config.js, then reload.');
        showGateView('gateError');
        return;
    }

    showGateView('gateLoading');
    watchConnection();
    fb.auth.onAuthStateChanged(handleAuthChange);
    checkForAppUpdate();
});

// The single place session changes are handled: sign in, sign out, token refresh,
// and the initial "was I already signed in?" resolution all land here.
function handleAuthChange(user) {
    detachData();
    currentUser = user;
    sessionAutoSet = false;

    if (!user) {
        cachedData = { schedule: {}, logs: [] };
        currentExerciseForLogging = null;
        showApp(false);
        showGateView('gateSignIn');
        return;
    }

    setText('brandSub', user.email || 'Signed in');
    setText('profileEmail', user.email || 'Signed in');
    loadProfileStats();

    // Hydrate from this account's own cache first so an offline launch still shows
    // the log instead of an indefinite spinner. The snapshot reconciles it later.
    const cached = readCache();
    if (cached) {
        cachedData = cached;
        showApp(true);
        renderAll();
    } else {
        showApp(false);
        setText('gateStatusText', 'Loading your training log…');
        showGateView('gateLoading');
        startBootTimeout();
    }

    attachData(user.uid);
}

// Access is decided by the server, not here: if the rules reject the read we get
// an error callback. Sign-up is open, so this now only happens if the rules
// were not published or the account was disabled.
function attachData(uid) {
    userRef = fb.db.ref('gymTracker/users/' + uid);
    dataBound = true;

    userRef.on('value', snapshot => {
        firstSnapshot = true;
        clearBootTimeout();

        const raw = snapshot.val();
        cachedData = normalizeRemote(raw);
        writeCache();

        showApp(true);
        renderAll();

        maybeImportLegacyData(raw);
        maybeShowOnboarding(raw);
    }, error => {
        clearBootTimeout();
        console.warn('Read rejected:', error && error.code);

        if (error && error.code === 'PERMISSION_DENIED') {
            renderDenied();
            showApp(false);
            showGateView('gateDenied');
        } else if (!firstSnapshot && !readCache()) {
            setText('gateStatusText', 'Could not load your log. Pull down to retry or reload.');
        }
    });
}

function detachData() {
    if (userRef && dataBound) userRef.off();
    userRef = null;
    dataBound = false;
    firstSnapshot = false;
    legacyChecked = false;
    onboardingChecked = false;
    clearBootTimeout();
}

let bootTimer = null;
function startBootTimeout() {
    clearBootTimeout();
    bootTimer = setTimeout(() => {
        if (!firstSnapshot) {
            setText('gateStatusText', 'Still connecting… check your network, or reload the page.');
        }
    }, BOOT_TIMEOUT_MS);
}
function clearBootTimeout() {
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
}

function showApp(visible) {
    const app = document.getElementById('app');
    const gate = document.getElementById('gate');
    if (app) app.hidden = !visible;
    if (gate) gate.hidden = visible;

    // The gate is dark and the app is light. The class goes on <html> so the
    // dark background also covers mobile overscroll past the body.
    document.documentElement.classList.toggle('auth-mode', !visible);

    // Both the login backdrop and the app's topbar are the same dark navy,
    // so the status bar colour never actually needs to change on sign-in —
    // the meta tag's initial value in index.html already covers both.
}

let sessionAutoSet = false;

function renderAll() {
    renderUnitLabels();   // the unit arrives with the data, so labels follow it
    renderLegacyPlans();
    // Once per sign-in, so later data snapshots never overwrite a manual edit.
    if (!sessionAutoSet) { sessionAutoSet = true; autoSetSessionNumber(); }
    renderCalendar();   // refresh the marks if the picker is open while data syncs
    selectDay(currentDay);
    updateDashboard();
    renderGreeting();
}

// `.info/connected` is readable regardless of the security rules.
function watchConnection() {
    fb.db.ref('.info/connected').on('value', snap => {
        const online = snap.val() === true;
        const badge = document.getElementById('offlineBadge');
        if (badge) badge.hidden = online;
        setText('profileConnectionStatus', online ? 'Online' : 'Offline — changes will sync later');
    });
}

// ==================== AUTH UI ====================

const AUTH_ERRORS = {
    'auth/invalid-email': 'That email address does not look right.',
    'auth/user-disabled': 'This account has been disabled.',
    'auth/user-not-found': 'No account with that email yet — create one below.',
    'auth/wrong-password': 'Wrong email or password.',
    'auth/invalid-credential': 'Wrong email or password.',
    'auth/invalid-login-credentials': 'Wrong email or password.',
    'auth/missing-password': 'Enter your password.',
    'auth/too-many-requests': 'Too many attempts. Wait a minute, then try again.',
    'auth/email-already-in-use': 'That email already has an account — sign in instead.',
    'auth/weak-password': 'Use at least 6 characters.',
    'auth/network-request-failed': 'No connection. Check your network and try again.',
    // The exact error you get if the provider was never switched on in the console.
    'auth/operation-not-allowed': 'Email/password sign-in is not enabled for this Firebase project yet.',
    // The most common post-deploy failure: the Pages domain was never added to
    // Firebase Authentication > Settings > Authorized domains.
    'auth/unauthorized-domain': 'This web address is not in the Firebase authorised-domains list yet.',
    'auth/account-exists-with-different-credential': 'That email already has an account. Sign in with your password instead.',
    'auth/popup-blocked': 'Your browser blocked the Google window. Allow pop-ups for this site and try again.'
};

function authMessage(err) {
    const code = err && err.code;
    return AUTH_ERRORS[code] || (err && err.message) || 'Something went wrong. Try again.';
}

function showGateView(id) {
    document.querySelectorAll('.gate-view').forEach(v => { v.hidden = v.id !== id; });
    document.querySelectorAll('.gate-error, .gate-ok').forEach(el => { el.hidden = true; });

    // Don't autofocus on touch devices — it throws up the keyboard unasked.
    if (!window.matchMedia('(pointer: coarse)').matches) {
        const input = document.querySelector('#' + id + ' input');
        if (input) input.focus();
    }
}

function showFieldError(id, message) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = message;
    el.hidden = !message;
}

function busy(buttonId, isBusy, label) {
    const btn = document.getElementById(buttonId);
    if (!btn) return;
    btn.disabled = isBusy;
    if (label) btn.textContent = label;
}

// ==================== GOOGLE SIGN-IN ====================
// Google refuses OAuth inside an embedded WebView ("disallowed_useragent"), so
// the APK uses the native account picker from @capacitor-firebase/authentication
// (skipNativeAuth: true in capacitor.config.json) and hands the resulting ID
// token to the same JS SDK the web build uses. One auth state, both platforms.
function nativeGoogleSignIn(btn) {
    const plugin = capPlugin('FirebaseAuthentication');
    const errorId = btn.dataset.error;
    showFieldError(errorId, '');
    if (!plugin) return showFieldError(errorId, 'Google sign-in is not available in this version of the app.');

    btn.disabled = true;
    plugin.signInWithGoogle()
        .then(result => {
            const idToken = result && result.credential && result.credential.idToken;
            if (!idToken) throw { code: 'auth/missing-id-token' };
            return fb.auth.signInWithCredential(firebase.auth.GoogleAuthProvider.credential(idToken));
        })
        .catch(err => {
            const msg = String((err && (err.message || err.code)) || '');
            // Backing out of the account picker is a choice, not an error.
            if (/cancel/i.test(msg)) return;
            console.warn('[google-signin]', err);
            showFieldError(errorId, AUTH_ERRORS[err && err.code] || 'Google sign-in failed. Try again, or use your email and password.');
        })
        .finally(() => { btn.disabled = false; });
}

// Clears the native Google session too, so the next sign-in offers the account
// picker instead of silently reusing the last account.
function signOutEverywhere() {
    const plugin = isNativeAndroidApp() && capPlugin('FirebaseAuthentication');
    if (plugin && plugin.signOut) plugin.signOut().catch(() => {});
    return fb.auth && fb.auth.signOut();
}

// ==================== DELETE ACCOUNT ====================
// Firebase only lets an account delete itself shortly after signing in, so the
// user always confirms who they are first. That also means nothing is deleted
// unless the final step can succeed.
const DELETE_ERRORS = {
    'auth/user-mismatch': 'Choose the same Google account you are signed in with.',
    'auth/requires-recent-login': 'For your security, sign out, sign back in, then delete your account.',
    'auth/popup-closed-by-user': null,
    'auth/cancelled-popup-request': null,
    'cancelled': null
};

function deleteErrorMessage(err) {
    const code = err && err.code;
    if (code in DELETE_ERRORS) return DELETE_ERRORS[code];
    if (/cancel/i.test(String((err && (err.message || code)) || ''))) return null;   // backed out of the native picker
    return AUTH_ERRORS[code] || 'Something went wrong. Check your connection and try again.';
}

async function reauthenticateForDelete(user) {
    const providers = (user.providerData || []).map(p => p && p.providerId);
    if (providers.includes('password')) {
        const password = await uiPrompt({
            title: "Confirm it's you",
            message: 'Enter the password for ' + (user.email || 'your account') + '.',
            input: { label: 'Password', type: 'password', autocomplete: 'current-password' },
            okLabel: 'Continue',
            danger: true
        });
        if (password === null) throw { code: 'cancelled' };
        return user.reauthenticateWithCredential(firebase.auth.EmailAuthProvider.credential(user.email, password));
    }
    if (providers.includes('google.com')) {
        if (isNativeAndroidApp()) {
            const plugin = capPlugin('FirebaseAuthentication');
            if (!plugin) throw { code: 'auth/operation-not-supported-in-this-environment' };
            const result = await plugin.signInWithGoogle();
            const idToken = result && result.credential && result.credential.idToken;
            if (!idToken) throw { code: 'auth/missing-id-token' };
            return user.reauthenticateWithCredential(firebase.auth.GoogleAuthProvider.credential(idToken));
        }
        return user.reauthenticateWithPopup(new firebase.auth.GoogleAuthProvider());
    }
    // Any other provider: user.delete() itself reports if a fresh sign-in is needed.
}

// Everything this app keeps on the device for one account ends in ":<uid>".
function clearLocalDataFor(uid) {
    const suffix = ':' + uid;
    const doomed = [];
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('gymTracker') && key.endsWith(suffix)) doomed.push(key);
    }
    doomed.forEach(key => localStorage.removeItem(key));
}

function setDeleteBusy(on) {
    const btn = document.getElementById('deleteAccountBtn');
    if (btn) { btn.disabled = on; btn.setAttribute('aria-busy', on ? 'true' : 'false'); }
}

async function deleteAccount() {
    const user = currentUser;
    if (!user || !fb.ready) return;
    if (!navigator.onLine) {
        return uiAlert("You're offline", 'Connect to the internet to delete your account.');
    }

    const typed = await uiPrompt({
        title: 'Delete your account?',
        message: 'Your sign-in, plans, legacy plans and every logged workout will be permanently deleted. Type DELETE to confirm.',
        input: { label: 'Type DELETE', autocomplete: 'off' },
        okLabel: 'Delete account',
        danger: true
    });
    if (typed === null) return;
    if (typed.trim().toUpperCase() !== 'DELETE') {
        return uiAlert('Account not deleted', 'Type DELETE in capitals to confirm.');
    }

    setDeleteBusy(true);
    try {
        await reauthenticateForDelete(user);
    } catch (err) {
        setDeleteBusy(false);
        const msg = deleteErrorMessage(err);
        if (msg) uiAlert('Account not deleted', msg);
        return;
    }

    const uid = user.uid;
    detachData();
    try {
        await fb.db.ref('gymTracker/users/' + uid).remove();
    } catch (err) {
        // An account the rules never let in has no data to remove.
        if (!/permission/i.test(String((err && (err.code || err.message)) || ''))) {
            console.warn('[delete] data removal failed', err);
            attachData(uid);
            setDeleteBusy(false);
            return uiAlert('Account not deleted', 'Your data could not be removed. Check your connection and try again.');
        }
    }

    try {
        await user.delete();
    } catch (err) {
        console.warn('[delete] auth deletion failed', err);
        attachData(uid);
        setDeleteBusy(false);
        return uiAlert('Sign-in not removed',
            'Your training data was deleted, but your sign-in could not be removed. ' + (deleteErrorMessage(err) || 'Try again.'));
    }

    clearLocalDataFor(uid);
    const plugin = isNativeAndroidApp() && capPlugin('FirebaseAuthentication');
    if (plugin && plugin.signOut) plugin.signOut().catch(() => {});
    setDeleteBusy(false);
    uiAlert('Account deleted', 'Your account and all of your training data have been removed.');
}

function wireGoogleSignIn() {
    const buttons = document.querySelectorAll('[data-google-signin]');
    if (isNativeAndroidApp()) {
        buttons.forEach(btn => btn.addEventListener('click', () => nativeGoogleSignIn(btn)));
        return;
    }

    buttons.forEach(btn => btn.addEventListener('click', () => {
        const errorId = btn.dataset.error;
        showFieldError(errorId, '');
        const provider = new firebase.auth.GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });

        btn.disabled = true;
        fb.auth.signInWithPopup(provider)
            .catch(err => {
                const code = err && err.code;
                // Closing the window is a choice, not an error.
                if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return;
                // Some mobile browsers block pop-ups outright: fall back to a full-page redirect.
                if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
                    return fb.auth.signInWithRedirect(provider);
                }
                showFieldError(errorId, code === 'auth/operation-not-allowed'
                    ? 'Google sign-in is not enabled for this Firebase project yet.'
                    : authMessage(err));
            })
            .finally(() => { btn.disabled = false; });
    }));

    // Surfaces an error from the redirect fallback; success arrives through onAuthStateChanged.
    if (fb.ready) fb.auth.getRedirectResult().catch(err => {
        showGateView('gateSignIn');
        showFieldError('signInError', authMessage(err));
    });
}

function wireAuthUI() {
    wireGoogleSignIn();
    const signIn = document.getElementById('gateSignIn');
    if (signIn) signIn.addEventListener('submit', e => {
        e.preventDefault();
        const email = document.getElementById('signInEmail').value.trim();
        const password = document.getElementById('signInPassword').value;
        if (!email || !password) return showFieldError('signInError', 'Enter your email and password.');

        showFieldError('signInError', '');
        busy('signInBtn', true, 'Signing in…');
        fb.auth.signInWithEmailAndPassword(email, password)
            .catch(err => showFieldError('signInError', authMessage(err)))
            .finally(() => busy('signInBtn', false, 'Sign in'));
    });

    const signUp = document.getElementById('gateSignUp');
    if (signUp) signUp.addEventListener('submit', e => {
        e.preventDefault();
        const name = cleanDisplayName(document.getElementById('signUpName').value);
        const email = document.getElementById('signUpEmail').value.trim();
        const password = document.getElementById('signUpPassword').value;
        const confirmPassword = document.getElementById('signUpConfirm').value;

        if (!name) return showFieldError('signUpError', 'Enter your name.');
        if (!email) return showFieldError('signUpError', 'Enter your email.');
        if (password.length < 6) return showFieldError('signUpError', 'Use at least 6 characters.');
        if (password !== confirmPassword) return showFieldError('signUpError', 'Those passwords do not match.');

        showFieldError('signUpError', '');
        busy('signUpBtn', true, 'Creating…');
        fb.auth.createUserWithEmailAndPassword(email, password)
            .then(cred => {
                // The account exists at this point; a failure here only loses the
                // name, which can be set again from Profile, so it is not fatal.
                if (!name || !cred || !cred.user) return;
                return cred.user.updateProfile({ displayName: name })
                    .then(() => { if (currentUser) renderGreeting(); })
                    .catch(err => console.warn('Could not save name:', err && err.code));
            })
            .catch(err => showFieldError('signUpError', authMessage(err)))
            .finally(() => busy('signUpBtn', false, 'Create account'));
    });

    const reset = document.getElementById('gateReset');
    if (reset) reset.addEventListener('submit', e => {
        e.preventDefault();
        const email = document.getElementById('resetEmail').value.trim();
        if (!email) return showFieldError('resetError', 'Enter your email.');

        showFieldError('resetError', '');
        busy('resetBtn', true, 'Sending…');
        fb.auth.sendPasswordResetEmail(email)
            .then(() => showFieldError('resetOk', 'Reset link sent. Check your inbox and spam folder.'))
            .catch(err => showFieldError('resetError', authMessage(err)))
            .finally(() => busy('resetBtn', false, 'Send reset link'));
    });

    const signOutBtn = document.getElementById('signOutBtn');
    if (signOutBtn) signOutBtn.addEventListener('click', signOutEverywhere);

    const deniedSignOut = document.getElementById('deniedSignOut');
    if (deniedSignOut) deniedSignOut.addEventListener('click', signOutEverywhere);

    const profileSignOutBtn = document.getElementById('profileSignOutBtn');
    if (profileSignOutBtn) profileSignOutBtn.addEventListener('click', signOutEverywhere);

    const editNameBtn = document.getElementById('editNameBtn');
    if (editNameBtn) editNameBtn.addEventListener('click', editDisplayName);

    const deleteAccountBtn = document.getElementById('deleteAccountBtn');
    if (deleteAccountBtn) deleteAccountBtn.addEventListener('click', deleteAccount);

    const recheck = document.getElementById('recheckBtn');
    if (recheck) recheck.addEventListener('click', () => {
        if (!currentUser) return;
        busy('recheckBtn', true, 'Checking…');
        detachData();
        attachData(currentUser.uid);
        setTimeout(() => busy('recheckBtn', false, 'Check again'), 1200);
    });

    const copyUid = document.getElementById('copyUidBtn');
    if (copyUid) copyUid.addEventListener('click', () => {
        const uid = currentUser && currentUser.uid;
        if (!uid) return;
        const done = () => { copyUid.textContent = 'Copied'; setTimeout(() => { copyUid.textContent = 'Copy'; }, 1600); };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(uid).then(done).catch(() => selectUidText());
        } else {
            selectUidText();
        }
    });
}

// Clipboard API needs a secure context; selecting the text is the fallback.
function selectUidText() {
    const code = document.getElementById('deniedUid');
    if (!code) return;
    const range = document.createRange();
    range.selectNodeContents(code);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
}

function renderDenied() {
    setText('deniedUid', (currentUser && currentUser.uid) || '—');
    setText('deniedEmail', currentUser && currentUser.email ? 'Signed in as ' + currentUser.email : '');
}

// ==================== HELPERS ====================

// Escape for HTML text and quoted-attribute contexts. Exercise names are
// free text, so anything interpolated into innerHTML goes through this.
function esc(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Read a design token so CSS stays the single source of truth for the palette.
function cssVar(name, fallback) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
}

function withAlpha(hex, alpha) {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
    const n = parseInt(full, 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// Parse a 'YYYY-MM-DD' key as local midnight. `new Date('2026-08-07')` is UTC,
// which renders as the previous day west of Greenwich.
function parseDateKey(key) {
    return new Date(String(key) + 'T00:00:00');
}

function toDateKey(date) {
    const pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function daysAgoKey(days) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - days);
    return toDateKey(d);
}

function formatDate(key) {
    return parseDateKey(key).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

// Stat-tile values: 1,284 / 12.9K / 3.4M
function compactNumber(n) {
    if (!isFinite(n)) return '—';
    if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (Math.abs(n) >= 1e4) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return n.toLocaleString();
}

// ----------------- Drop sets -----------------
// A set is typed as "10" or "6+2": 6 reps at the working weight plus 2 drop-set
// reps after lowering it. Stored as { reps: 6, drop: 2 }; older sets have no
// `drop`. Returns null for anything that is not one of those two shapes.
function parseSetInput(text) {
    const m = String(text == null ? '' : text).trim().match(/^(\d+)\s*(?:\+\s*(\d+))?$/);
    if (!m) return null;
    const reps = parseInt(m[1], 10);
    const drop = m[2] ? parseInt(m[2], 10) : 0;
    if (reps <= 0) return null;
    return drop > 0 ? { reps, drop } : { reps };
}

function formatSet(s) {
    return s && s.drop ? `${s.reps}+${s.drop}` : String((s && s.reps) || '');
}

function setTotal(s) {
    return ((s && s.reps) || 0) + ((s && s.drop) || 0);
}

// ----------------- Units (kg / lb) -----------------
// Weights are always stored in kg. The account's unit setting only changes how
// they are shown and typed, so switching units never rewrites saved data.
const LB_PER_KG = 2.20462262;
function weightUnit() {
    return cachedData && cachedData.settings && cachedData.settings.units === 'lb' ? 'lb' : 'kg';
}
// kg -> number in the chosen unit, to one decimal ("85", "187.4"). null stays null.
function kgToDisplay(kg) {
    if (typeof kg !== 'number' || !isFinite(kg)) return null;
    const v = weightUnit() === 'lb' ? kg * LB_PER_KG : kg;
    return Math.round(v * 10) / 10;
}
// A number typed in the chosen unit -> kg, kept to 2 decimals.
function displayToKg(v) {
    return Math.round((weightUnit() === 'lb' ? v / LB_PER_KG : v) * 100) / 100;
}
function fmtWeight(kg) {
    const v = kgToDisplay(kg);
    return v == null ? '' : String(v);
}
function fmtWeightUnit(kg) {
    const v = kgToDisplay(kg);
    return v == null ? '' : `${v} ${weightUnit()}`;
}

// ----------------- Weight per set -----------------
// Each set can carry its own weight. Typed as text so "42,5" works on keyboards
// with a decimal comma. Input is in the chosen unit; returns { ok, value } with
// value in kg, or null when blank.
const MAX_SET_WEIGHT = 1000;   // kg
function parseWeightInput(text) {
    const t = String(text == null ? '' : text).trim().replace(',', '.');
    if (!t) return { ok: true, value: null };
    if (!/^\d+(\.\d+)?$/.test(t)) return { ok: false, value: null };
    const v = parseFloat(t);
    if (!(v > 0)) return { ok: false, value: null };
    const kg = displayToKg(v);
    if (!(kg > 0) || kg > MAX_SET_WEIGHT) return { ok: false, value: null };
    return { ok: true, value: kg };
}

// "12×80" / "6+2×85" / "10" (no weight on that set), in the chosen unit
function formatSetWithWeight(s) {
    return formatSet(s) + (s && typeof s.weight === 'number' ? '×' + fmtWeight(s.weight) : '');
}

// The heaviest set, which is what the single "weight" of a session means in
// charts, history and older app versions.
function topSetWeight(sets) {
    return (Array.isArray(sets) ? sets : []).reduce((m, s) => (s && typeof s.weight === 'number' && s.weight > m ? s.weight : m), 0) || null;
}

function dropRepsOf(log) {
    return (Array.isArray(log.sets) ? log.sets : []).reduce((n, s) => n + ((s && s.drop) || 0), 0);
}

// Total reps for a log (drop-set reps included), tolerating older records that stored `reps` only.
function repsOf(log) {
    if (typeof log.totalReps === 'number') return log.totalReps;
    if (Array.isArray(log.sets) && log.sets.length) return log.sets.reduce((s, it) => s + setTotal(it), 0);
    if (typeof log.reps === 'number') return log.reps;
    return 0;
}

// Body stats live in per-account localStorage (the database rules only allow
// schedule/logs, so they are not synced across devices).
const PROFILE_FIELDS = { height: 'profHeight', weight: 'profWeight', calories: 'profCalories', target: 'profTarget' };
const BODY_WEIGHT_FIELDS = ['weight', 'target'];   // stored in kg, shown in the chosen unit

function profileKey() {
    return currentUser ? 'gymTrackerProfile:' + currentUser.uid : null;
}

function loadProfileStats() {
    const key = profileKey();
    let saved = {};
    try { saved = (key && JSON.parse(localStorage.getItem(key))) || {}; } catch (err) { saved = {}; }
    Object.keys(PROFILE_FIELDS).forEach(k => {
        const el = document.getElementById(PROFILE_FIELDS[k]);
        if (!el) return;
        const v = saved[k];
        el.value = v == null ? '' : (BODY_WEIGHT_FIELDS.includes(k) ? fmtWeight(v) : v);
    });
}

document.addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('profileStatsForm');
    if (!form) return;
    form.addEventListener('submit', e => {
        e.preventDefault();
        const key = profileKey();
        if (!key) return;
        const data = {};
        Object.keys(PROFILE_FIELDS).forEach(k => {
            const v = parseFloat(document.getElementById(PROFILE_FIELDS[k]).value);
            if (isFinite(v) && v > 0) data[k] = BODY_WEIGHT_FIELDS.includes(k) ? displayToKg(v) : v;
        });
        localStorage.setItem(key, JSON.stringify(data));
        setText('profileStatsStatus', 'Saved');
        setTimeout(() => setText('profileStatsStatus', ''), 2000);
    });
});

function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
}

function setHTML(id, value) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = value;
}

// Counts a stat tile up from its current displayed value to `target`,
// re-formatting on every frame via `formatter` (e.g. compactNumber). Skips
// straight to the final value under prefers-reduced-motion.
function animateCountUp(id, target, formatter) {
    const el = document.getElementById(id);
    if (!el || !isFinite(target)) return;

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        el.innerHTML = formatter(target);
        return;
    }

    const duration = 600;
    const start = performance.now();

    function frame(now) {
        const p = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - p, 3); // ease-out cubic
        el.innerHTML = formatter(Math.round(target * eased));
        if (p < 1) requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
}

function setTodayDate() {
    const input = document.getElementById('sessionDate');
    if (input && !input.value) input.value = toDateKey(new Date());
    updateSessionDateLabel();
}

// ==================== DATE PICKER (marks logged days) ====================
// The native date picker can't highlight dates, so the Home date field opens
// this month grid instead. #sessionDate stays the single source of truth.
let calMonth = null; // Date at the 1st of the month being shown

function updateSessionDateLabel() {
    const value = document.getElementById('sessionDate').value;
    setText('sessionDateLabel', value
        ? parseDateKey(value).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
        : 'Pick a date');
}

function setSessionDate(key) {
    const input = document.getElementById('sessionDate');
    input.value = key;
    updateSessionDateLabel();
    handleSessionDateChange();
}

function loggedDaysByDate() {
    const map = {};
    getLogsData().forEach(log => {
        if (!log.date) return;
        if (!map[log.date]) map[log.date] = new Set();
        const day = parseInt(log.day);
        if (!isNaN(day)) map[log.date].add(day);
    });
    return map;
}

function renderCalendar() {
    if (!calMonth) return;
    const logged = loggedDaysByDate();
    const selected = document.getElementById('sessionDate').value;
    const today = toDateKey(new Date());
    const year = calMonth.getFullYear();
    const month = calMonth.getMonth();

    setText('calTitle', calMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }));

    const lead = (new Date(year, month, 1).getDay() + 6) % 7; // Monday-first
    const count = new Date(year, month + 1, 0).getDate();
    const cells = [];
    for (let i = 0; i < lead; i++) cells.push('<span></span>');
    for (let d = 1; d <= count; d++) {
        const key = toDateKey(new Date(year, month, d));
        const days = logged[key];
        const cls = ['cal-day'];
        if (days) cls.push('is-logged');
        if (key === selected) cls.push('is-selected');
        if (key === today) cls.push('is-today');
        const dayList = days && days.size ? [...days].sort().map(n => 'Day ' + n).join(', ') : '';
        const label = parseDateKey(key).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })
            + (days ? ' — logged' + (dayList ? ' (' + dayList + ')' : '') : '');
        cells.push(`<button type="button" class="${cls.join(' ')}" data-date="${key}"
            aria-label="${label}" title="${label}"${key === selected ? ' aria-current="date"' : ''}>${d}</button>`);
    }
    document.getElementById('calDays').innerHTML = cells.join('');
}

function openCalendar() {
    const value = document.getElementById('sessionDate').value;
    const base = value ? parseDateKey(value) : new Date();
    calMonth = new Date(base.getFullYear(), base.getMonth(), 1);
    renderCalendar();
    document.getElementById('calPopover').hidden = false;
    document.getElementById('sessionDateBtn').setAttribute('aria-expanded', 'true');
    const sel = document.querySelector('#calDays .is-selected') || document.querySelector('#calDays .cal-day');
    if (sel) sel.focus();
}

function closeCalendar(returnFocus) {
    const pop = document.getElementById('calPopover');
    if (!pop || pop.hidden) return;
    pop.hidden = true;
    document.getElementById('sessionDateBtn').setAttribute('aria-expanded', 'false');
    if (returnFocus) document.getElementById('sessionDateBtn').focus();
}

function shiftCalendar(months) {
    calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth() + months, 1);
    renderCalendar();
}

function wireCalendar() {
    const btn = document.getElementById('sessionDateBtn');
    const pop = document.getElementById('calPopover');
    if (!btn || !pop) return;

    btn.addEventListener('click', () => (pop.hidden ? openCalendar() : closeCalendar(false)));
    document.getElementById('calPrev').addEventListener('click', () => shiftCalendar(-1));
    document.getElementById('calNext').addEventListener('click', () => shiftCalendar(1));
    document.getElementById('calToday').addEventListener('click', () => {
        setSessionDate(toDateKey(new Date()));
        closeCalendar(true);
    });
    document.getElementById('calDays').addEventListener('click', e => {
        const day = e.target.closest('.cal-day');
        if (!day) return;
        setSessionDate(day.dataset.date);
        closeCalendar(true);
    });
    pop.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.stopPropagation(); closeCalendar(true); }
    });
    document.addEventListener('click', e => {
        if (!pop.hidden && !pop.contains(e.target) && !btn.contains(e.target)) closeCalendar(false);
    });
}

// Fallback when the account has no display name yet (e.g. "sandy.k92@x.com" -> "Sandy").
function greetingNameFromEmail(email) {
    if (!email) return 'there';
    const local = email.split('@')[0] || '';
    const token = local.split(/[._+0-9-]+/).filter(Boolean)[0] || local;
    return token.charAt(0).toUpperCase() + token.slice(1);
}

// The name lives on the Firebase Auth account itself (set at sign-up, by
// Google, or from "Edit name"), so it follows the user to every device and
// needs no database rule.
const DISPLAY_NAME_MAX = 60;
function displayNameOf(user) {
    const set = user && (user.displayName || '').trim();
    return set || greetingNameFromEmail(user && user.email);
}
function firstNameOf(user) {
    return displayNameOf(user).split(/\s+/)[0];
}

// Google photo when there is one, otherwise the initial. Only rebuilt when the
// inputs change, because renderGreeting runs on every data snapshot.
function renderAvatar(id, name, photoURL) {
    const el = document.getElementById(id);
    if (!el) return;
    const initial = (name || '?').charAt(0).toUpperCase();
    const key = (photoURL || '') + '|' + initial;
    if (el.dataset.avatarKey === key) return;
    el.dataset.avatarKey = key;
    el.textContent = initial;
    if (!photoURL) return;
    const img = new Image();
    img.alt = '';
    img.referrerPolicy = 'no-referrer';   // Google photo URLs can refuse hotlinked referrers
    img.decoding = 'async';
    img.onload = () => { if (el.dataset.avatarKey === key) { el.textContent = ''; el.appendChild(img); } };
    img.src = photoURL;                   // on error the initial simply stays
}

// Collapses whitespace and caps the length; returns '' when nothing usable is left.
function cleanDisplayName(raw) {
    return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, DISPLAY_NAME_MAX);
}

async function editDisplayName() {
    if (!currentUser) return;
    const current = (currentUser.displayName || '').trim();
    const raw = await uiPrompt({
        title: 'Your name',
        message: 'Shown on Home and in your profile.',
        input: { label: 'Name', value: current || displayNameOf(currentUser), autocomplete: 'name' },
        okLabel: 'Save name'
    });
    if (raw === null) return;
    const name = cleanDisplayName(raw);
    if (!name) return uiAlert('Name not saved', 'Enter at least one letter for your name.');
    if (name === current) return;
    try {
        await currentUser.updateProfile({ displayName: name });
        renderGreeting();
        showToast('Name updated');
    } catch (err) {
        console.warn('updateProfile failed:', err && err.code);
        uiAlert('Name not saved', "Couldn't reach the server. Check your connection and try again.");
    }
}

function renderGreeting() {
    const name = firstNameOf(currentUser);
    const full = displayNameOf(currentUser);
    const photo = currentUser && currentUser.photoURL;
    setText('greetingHi', `Hi ${name} \u{1F44B}`);
    renderAvatar('greetingAvatar', name, photo);
    renderAvatar('profileAvatar', name, photo);
    setText('profileName', full);
    setText('profileEmail', (currentUser && currentUser.email) || 'Signed in');

    const streak = trainingStreakWeeks(getLogsData());
    setText('greetingSub', streak
        ? `\u{1F525} ${streak}-week streak — keep it going.`
        : "Let's build your first streak this week.");
}

// ----------------- Add Exercise bottom sheet -----------------
function wireSheetUI() {
    const backdrop = document.getElementById('addExerciseSheet');
    if (backdrop) backdrop.addEventListener('click', e => {
        if (e.target === backdrop) closeAddExerciseSheet();
    });

    const updateBackdrop = document.getElementById('updateSheet');
    if (updateBackdrop) updateBackdrop.addEventListener('click', e => {
        if (e.target === updateBackdrop) dismissAppUpdate();
    });
}

function handleSheetKeydown(e) {
    if (e.key === 'Escape') closeAddExerciseSheet();
}

function openAddExerciseSheet() {
    const sheet = document.getElementById('addExerciseSheet');
    if (!sheet) return;
    setText('sheetDayHint', `Adding to Day ${currentDay}`);
    const input = document.getElementById('exerciseName');
    if (input) input.value = '';
    libraryMuscle = 'all';
    renderLibrary();
    sheet.hidden = false;
    document.addEventListener('keydown', handleSheetKeydown);
    if (!window.matchMedia('(pointer: coarse)').matches) {
        const input = document.getElementById('exerciseName');
        if (input) input.focus();
    }
}

function closeAddExerciseSheet() {
    const sheet = document.getElementById('addExerciseSheet');
    if (!sheet) return;
    sheet.hidden = true;
    document.removeEventListener('keydown', handleSheetKeydown);
}

// ----------------- Progress ring -----------------
// Sets stroke-dasharray/offset from the circle's own radius, so the markup
// controls the ring's size and this stays purely a percentage renderer.
function renderRing(circleId, valueId, pct) {
    const circle = document.getElementById(circleId);
    if (!circle) return;
    const clamped = Math.max(0, Math.min(100, pct));
    const r = circle.r.baseVal.value;
    const circ = 2 * Math.PI * r;
    circle.style.setProperty('--ring-circ', circ);
    circle.style.setProperty('--ring-offset', circ - (circ * clamped) / 100);
    setText(valueId, clamped + '%');
}

// Real, derived-from-data progress for whatever day/date/session is
// currently selected on Home — the same filter logic updateExercisesToday()
// already uses, factored out so the hero card and ring can share it.
function computeTodayProgress() {
    const sessionDate = document.getElementById('sessionDate').value;
    const sessionDay = parseInt(document.getElementById('sessionDay').value) || 1;
    const sessionNumber = parseInt(document.getElementById('sessionNumber').value) || 1;
    const exercises = getScheduleData()[`day${sessionDay}`] || [];
    const logs = getLogsData();

    const completed = exercises.filter(ex => logs.some(log =>
        log.date === sessionDate &&
        log.exercise === ex.name &&
        (parseInt(log.sessionNumber) || 1) === sessionNumber
    )).length;
    const total = exercises.length;
    const pct = total ? Math.round((completed / total) * 100) : 0;

    return { sessionDay, sessionDate, total, completed, pct, exercises };
}

// ----------------- Weekly Plan preview (Home) -----------------
// Real, derived from the same schedule the Plan tab edits — a day's dot
// lights up when it has at least one planned exercise, no fabricated data.
function renderWeekStrip() {
    const container = document.getElementById('weekStrip');
    if (!container) return;
    const schedule = getScheduleData();
    const currentSessionDay = parseInt(document.getElementById('sessionDay').value) || 1;

    container.innerHTML = Array.from({ length: 7 }, (_, i) => i + 1).map(day => {
        const exercises = schedule[`day${day}`] || [];
        const hasPlan = exercises.length > 0;
        return `
            <button type="button" class="week-strip-day ${hasPlan ? 'has-plan' : ''} ${day === currentSessionDay ? 'is-today' : ''}"
                    onclick="jumpToDay(${day})" title="${esc(dayLabel(day))}" aria-label="${esc(dayLabel(day))}, ${exercises.length} exercise${exercises.length === 1 ? '' : 's'} planned">
                <span class="week-strip-label">D${day}</span>
                <span class="week-strip-dot"></span>
                <span class="week-strip-count">${exercises.length || '—'}</span>
            </button>
        `;
    }).join('');
}

// Points Home's own session-day input at the tapped day, reusing the exact
// same update path the number input already drives — hero, ring, stats and
// the exercise list all stay in sync from one source of truth.
function jumpToDay(day) {
    const input = document.getElementById('sessionDay');
    if (!input) return;
    input.value = day;
    updateExercisesToday();
    populateExerciseSelect();
    renderWeekStrip();
}

function scrollWeekStrip(direction) {
    const container = document.getElementById('weekStrip');
    if (container) container.scrollBy({ left: direction * 120, behavior: 'smooth' });
}

function focusTodayExercises() {
    const container = document.getElementById('exercisesToday');
    if (!container) return;
    container.scrollIntoView({ behavior: 'smooth', block: 'start' });

    // Jump straight into logging the next undone exercise, if there is one.
    const next = container.querySelector('.exercise-card.is-clickable:not(.completed)');
    if (next) setTimeout(() => next.click(), 350);
}

function renderHero() {
    const heroCard = document.getElementById('heroCard');
    if (!heroCard) return;
    const { sessionDay, total, completed, pct, exercises } = computeTodayProgress();

    // Picture follows the day's actual planned exercises, not a fixed
    // day-number lookup — re-inferred on every render so editing the plan
    // (or switching days) updates the photo automatically.
    const group = inferMuscleGroup(exercises);
    heroCard.style.setProperty('--hero-photo', `url('${imageForMuscleGroup(group)}')`);
    const groupLabel = group !== 'rest' ? group.charAt(0).toUpperCase() + group.slice(1) + ' · ' : '';

    setText('heroTitle', dayLabel(sessionDay));
    const ctaBtn = document.getElementById('heroCtaBtn');

    if (total === 0) {
        heroCard.classList.add('is-empty');
        setText('heroMeta', 'Nothing planned for this day yet.');
        setText('heroCtaLabel', 'Plan this day');
        if (ctaBtn) ctaBtn.onclick = () => switchTab('planner');
    } else {
        heroCard.classList.remove('is-empty');
        setHTML('heroMeta', `${groupLabel}${total} exercise${total === 1 ? '' : 's'}<span class="dot"></span>${completed} of ${total} done`);
        setText('heroCtaLabel', completed >= total ? 'Workout complete' : 'Start Workout');
        if (ctaBtn) ctaBtn.onclick = focusTodayExercises;
    }

    const fill = document.getElementById('heroProgressFill');
    if (fill) fill.style.setProperty('--pct', pct + '%');

    renderRing('todayRing', 'todayRingValue', pct);
    setText('todayProgressCopy', total ? `${completed} / ${total} exercises completed` : 'Nothing planned yet');
}

function wireDashboardInputs() {
    // 'change' is the right event for a date input: it fires once the picker
    // commits a complete date, not on every partial keystroke.
    wireCalendar();

    const dayInput = document.getElementById('sessionDay');
    if (dayInput) {
        dayInput.value = dayInput.value || 1;
        dayInput.addEventListener('input', () => {
            autoSetSessionNumber();
            updateExercisesToday();
            populateExerciseSelect();
            handleSessionNumberChange();
        });
    }
    const sessionNumberInput = document.getElementById('sessionNumber');
    if (sessionNumberInput) {
        sessionNumberInput.value = sessionNumberInput.value || 1;
        sessionNumberInput.addEventListener('input', () => {
            updateExercisesToday();
            populateExerciseSelect();
            handleSessionNumberChange();
        });
    }
}

function initChartDefaults() {
    if (typeof Chart === 'undefined') return;
    Chart.defaults.font.family = cssVar('--sans', 'system-ui, sans-serif');
    Chart.defaults.font.size = 11;
    Chart.defaults.color = cssVar('--ink-muted', '#53657D');
}

// ==================== DATA MANAGEMENT ====================

// The synchronous read surface every render function uses. `logs` stays an array
// here even though it is stored keyed, so no rendering code had to change; each
// entry carries the Firebase key as `id` so it can be written individually.
let cachedData = { schedule: {}, logs: [] };

function loadAllData() {
    return cachedData;
}

function getScheduleData() {
    return loadAllData().schedule || {};
}

function getLogsData() {
    return loadAllData().logs || [];
}

// Cache is per-account: a single shared key would let two friends on one phone
// read each other's data straight out of localStorage.
function storageKey() {
    return currentUser ? 'gymTrackerData:' + currentUser.uid : null;
}

function readCache() {
    const key = storageKey();
    if (!key) return null;
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return {
            schedule: parsed.schedule || {},
            logs: Array.isArray(parsed.logs) ? parsed.logs : [],
            planHistory: Array.isArray(parsed.planHistory) ? parsed.planHistory : [],
            settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {},
            dayNames: cleanDayNames(parsed.dayNames)
        };
    } catch (err) {
        console.warn('Could not read local cache:', err);
        return null;
    }
}

function writeCache() {
    const key = storageKey();
    if (!key) return;
    try {
        localStorage.setItem(key, JSON.stringify(cachedData));
    } catch (err) {
        console.warn('Could not write local cache:', err);
    }
}

// Firebase returns `logs` as a keyed object; older data may arrive as an array,
// and a schedule day can come back keyed if it was ever written sparsely.
function normalizeSchedule(schedule) {
    const out = {};
    Object.keys(schedule || {}).forEach(dayKey => {
        const value = schedule[dayKey];
        if (Array.isArray(value)) {
            out[dayKey] = value.filter(Boolean);
        } else if (value && typeof value === 'object') {
            out[dayKey] = Object.keys(value).map(k => value[k]).filter(Boolean);
        }
    });
    return out;
}

function normalizeRemote(raw) {
    const out = { schedule: {}, logs: [], planHistory: [], settings: {}, dayNames: {} };
    if (!raw || typeof raw !== 'object') return out;

    const st = raw.settings || {};
    if (st.units === 'lb' || st.units === 'kg') out.settings.units = st.units;

    out.schedule = normalizeSchedule(raw.schedule);
    out.dayNames = cleanDayNames(raw.dayNames);

    // Legacy plans: snapshots of earlier schedules, newest first.
    const history = raw.planHistory || {};
    Object.keys(history).forEach(k => {
        const p = history[k];
        if (p && typeof p === 'object') {
            out.planHistory.push({ id: k, name: String(p.name || 'Saved plan'), savedAt: Number(p.savedAt) || 0, schedule: normalizeSchedule(p.schedule), dayNames: cleanDayNames(p.dayNames) });
        }
    });
    out.planHistory.sort((a, b) => b.savedAt - a.savedAt);

    const logs = raw.logs;
    if (Array.isArray(logs)) {
        logs.forEach((log, i) => { if (log) out.logs.push(Object.assign({ id: String(i) }, log)); });
    } else if (logs && typeof logs === 'object') {
        Object.keys(logs).forEach(k => { if (logs[k]) out.logs.push(Object.assign({ id: k }, logs[k])); });
    }

    return out;
}

// A chronologically-sortable key, generated client-side without touching the network.
function newLogId() {
    if (userRef) {
        try { return userRef.child('logs').push().key; } catch (err) { /* fall through */ }
    }
    return 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// Scoped multi-path write. Nothing here sends the whole tree, so an incoming
// snapshot can no longer be overwritten by a stale local copy — which is what
// made the previous `set()` on every save lose data.
function pushUpdate(updates) {
    if (!userRef) return Promise.resolve();
    return userRef.update(updates).catch(err => {
        // A rejection is a real problem (denied or invalid). Network drops don't
        // reject — the SDK queues the write and replays it on reconnect.
        console.error('Save rejected:', err);
        const code = (err && err.code) || '';
        if (String(code).toUpperCase().indexOf('PERMISSION') !== -1) {
            uiAlert('Could not save', 'This account does not have access yet.');
        } else {
            uiAlert('Could not save', (err && err.message) || code || 'Something went wrong. Try again.');
        }
    });
}

function saveScheduleDay(dayNumber, exercises) {
    const dayKey = 'day' + dayNumber;
    if (!cachedData.schedule) cachedData.schedule = {};
    cachedData.schedule[dayKey] = exercises;
    writeCache();
    // Firebase deletes empty arrays anyway; null states the intent.
    return pushUpdate({ ['schedule/' + dayKey]: exercises.length ? exercises : null });
}

// One-time offer to carry over data written before sign-in existed.
async function maybeImportLegacyData(remoteRaw) {
    if (legacyChecked) return;
    legacyChecked = true;

    const remoteEmpty = !remoteRaw || (!remoteRaw.schedule && !remoteRaw.logs);
    if (!remoteEmpty) return;

    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return;

    let legacy;
    try { legacy = JSON.parse(raw); } catch (err) { return; }

    const days = Object.keys((legacy && legacy.schedule) || {});
    const logs = (legacy && Array.isArray(legacy.logs)) ? legacy.logs : [];
    if (!days.length && !logs.length) { localStorage.removeItem(LEGACY_STORAGE_KEY); return; }

    const ok = await uiConfirm({
        title: 'Import earlier data?',
        message: 'Found data saved on this device from before sign-in was added ('
            + days.length + ' training day(s), ' + logs.length + ' session(s)). Import it into this account?',
        okLabel: 'Import',
        cancelLabel: 'Not now'
    });
    if (!ok) { localStorage.removeItem(LEGACY_STORAGE_KEY); return; }

    const updates = {};
    days.forEach(dayKey => {
        const list = legacy.schedule[dayKey];
        if (Array.isArray(list) && list.length) updates['schedule/' + dayKey] = list;
    });
    logs.forEach(log => {
        if (!log || !log.date || !log.exercise) return;
        updates['logs/' + newLogId()] = sanitizeLog(log);
    });

    if (!Object.keys(updates).length) { localStorage.removeItem(LEGACY_STORAGE_KEY); return; }
    pushUpdate(updates).then(() => localStorage.removeItem(LEGACY_STORAGE_KEY));
}

// The stored shape is pinned by .validate in database.rules.json — extra keys are
// rejected, so `id` (a client-side convenience) must never be written.
function sanitizeLog(log) {
    const sets = (Array.isArray(log.sets) ? log.sets : [])
        .map(s => {
            const out = { reps: parseInt(s && s.reps) || 0 };
            const drop = parseInt(s && s.drop) || 0;
            if (drop > 0) out.drop = drop;   // only written when used: older rules reject the key
            const w = parseFloat(s && s.weight);
            if (w > 0 && w <= MAX_SET_WEIGHT) out.weight = Math.round(w * 100) / 100;
            return out;
        })
        .filter(s => s.reps > 0);

    const clean = {
        exercise: String(log.exercise),
        date: String(log.date),
        sessionNumber: parseInt(log.sessionNumber) || 1,
        sets: sets,
        totalReps: sets.length ? sets.reduce((s, it) => s + setTotal(it), 0) : repsOf(log)
    };
    const day = parseInt(log.day);
    if (!isNaN(day)) clean.day = day;
    if (log.sessionName) clean.sessionName = String(log.sessionName);
    // Per-set weights win; a log without them keeps its single session weight.
    const top = topSetWeight(sets);
    const weight = top != null ? top : parseFloat(log.weight);
    if (!isNaN(weight) && weight != null) clean.weight = weight;
    return clean;
}

// ==================== EXERCISE LIBRARY ====================
// Common lifts, grouped by muscle, so most exercises are a tap instead of
// typing. Exercises the user already has (plan or logs) are offered too.
const EXERCISE_LIBRARY = {
    Chest: ['Bench press', 'Incline bench press', 'Decline bench press', 'Dumbbell bench press', 'Incline dumbbell press',
        'Machine chest press', 'Chest fly', 'Cable crossover', 'Pec deck', 'Push-up', 'Dips'],
    Back: ['Deadlift', 'Pull-up', 'Chin-up', 'Lat pulldown', 'Barbell row', 'Dumbbell row', 'Seated cable row', 'T-bar row',
        'Straight-arm pulldown', 'Face pull', 'Rack pull', 'Back extension'],
    Legs: ['Squat', 'Front squat', 'Goblet squat', 'Hack squat', 'Leg press', 'Romanian deadlift', 'Sumo deadlift',
        'Bulgarian split squat', 'Walking lunge', 'Step-up', 'Leg extension', 'Leg curl', 'Hip thrust', 'Glute bridge',
        'Calf raise', 'Seated calf raise'],
    Shoulders: ['Overhead press', 'Dumbbell shoulder press', 'Machine shoulder press', 'Arnold press', 'Lateral raise',
        'Cable lateral raise', 'Front raise', 'Rear delt fly', 'Upright row', 'Shrug'],
    Arms: ['Biceps curl', 'Dumbbell curl', 'Hammer curl', 'Preacher curl', 'Cable curl', 'Concentration curl',
        'Triceps pushdown', 'Overhead triceps extension', 'Skull crusher', 'Close-grip bench press', 'Triceps kickback'],
    Core: ['Plank', 'Side plank', 'Crunch', 'Cable crunch', 'Hanging leg raise', 'Leg raise', 'Russian twist',
        'Ab wheel rollout', 'Mountain climber']
};
const MUSCLE_GROUPS = Object.keys(EXERCISE_LIBRARY);
let libraryMuscle = 'all';

function normName(name) {
    return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}
function cleanExerciseName(raw) {
    const t = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
}

// Every name the user has used, in their own spelling.
function userExerciseNames() {
    const names = new Map();
    const add = n => { const k = normName(n); if (k && !names.has(k)) names.set(k, String(n).trim()); };
    Object.values(getScheduleData()).forEach(list => (list || []).forEach(ex => ex && add(ex.name)));
    getLogsData().forEach(l => add(l.exercise));
    return names;
}

// The spelling to store: the user's existing one first (their history is
// keyed by it), then the library's, else what they typed.
function canonicalExerciseName(name) {
    const key = normName(name);
    const mine = userExerciseNames().get(key);
    if (mine) return mine;
    for (const group of MUSCLE_GROUPS) {
        const hit = EXERCISE_LIBRARY[group].find(n => normName(n) === key);
        if (hit) return hit;
    }
    return name;
}

function libraryEntries() {
    const seen = new Set();
    const out = [];
    MUSCLE_GROUPS.forEach(group => EXERCISE_LIBRARY[group].forEach(name => {
        seen.add(normName(name));
        out.push({ name, group });
    }));
    userExerciseNames().forEach((name, key) => {
        if (!seen.has(key)) out.push({ name, group: 'Yours' });
    });
    return out;
}

function renderLibrary() {
    const list = document.getElementById('libraryList');
    const chips = document.getElementById('muscleChips');
    if (!list || !chips) return;
    const input = document.getElementById('exerciseName');
    const query = normName(input ? input.value : '');
    const tokens = query ? query.split(' ') : [];

    chips.innerHTML = ['all'].concat(MUSCLE_GROUPS).map(g => `
        <button type="button" class="chip${libraryMuscle === g ? ' active' : ''}" role="radio"
                aria-checked="${libraryMuscle === g}" data-muscle="${esc(g)}">${g === 'all' ? 'All' : esc(g)}</button>`).join('');

    const onDay = new Set(((getScheduleData()['day' + currentDay]) || []).map(ex => normName(ex && ex.name)));
    let rows = libraryEntries()
        .filter(e => libraryMuscle === 'all' || e.group === libraryMuscle)
        .filter(e => tokens.every(t => normName(e.name).includes(t)));
    if (query) {
        rows.sort((a, b) => {
            const as = normName(a.name).startsWith(query), bs = normName(b.name).startsWith(query);
            return as === bs ? a.name.localeCompare(b.name) : (as ? -1 : 1);
        });
    }

    const exact = query && libraryEntries().some(e => normName(e.name) === query);
    const custom = query && !exact
        ? `<button type="button" class="library-row library-custom" data-add-name="${esc(cleanExerciseName(input.value))}">
               <span class="library-copy"><span class="library-name">Add “${esc(cleanExerciseName(input.value))}”</span>
               <span class="library-meta">Your own exercise</span></span>
               <svg class="icon" aria-hidden="true"><use href="#i-plus"/></svg>
           </button>` : '';

    // The custom option goes last when there are matches, so Enter (first row)
    // picks the best match; with no matches it is the only row.
    list.innerHTML = rows.map(e => {
        const added = onDay.has(normName(e.name));
        return `
            <button type="button" class="library-row${added ? ' is-added' : ''}" data-add-name="${esc(e.name)}" ${added ? 'aria-disabled="true"' : ''}>
                <span class="library-copy"><span class="library-name">${esc(e.name)}</span>
                <span class="library-meta">${e.group === 'Yours' ? 'Your exercise' : esc(e.group)}</span></span>
                <svg class="icon" aria-hidden="true"><use href="#i-${added ? 'check' : 'plus'}"/></svg>
            </button>`;
    }).join('') + custom || '<p class="card-hint library-empty">No matches.</p>';
}

function wireLibrary() {
    const input = document.getElementById('exerciseName');
    if (input) {
        input.addEventListener('input', renderLibrary);
        input.addEventListener('keydown', e => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            // Enter takes the first row: the best match, or the custom name.
            const first = document.querySelector('#libraryList .library-row:not(.is-added)');
            if (first) addExerciseToDay(first.dataset.addName);
            else if (input.value.trim()) addExerciseToDay();
        });
    }
    const chips = document.getElementById('muscleChips');
    if (chips) chips.addEventListener('click', e => {
        const chip = e.target.closest('[data-muscle]');
        if (!chip) return;
        libraryMuscle = chip.dataset.muscle;
        renderLibrary();
    });
    const list = document.getElementById('libraryList');
    if (list) list.addEventListener('click', e => {
        const row = e.target.closest('[data-add-name]');
        if (!row) return;
        if (row.classList.contains('is-added')) { showToast(`${row.dataset.addName} is already on Day ${currentDay}`); return; }
        addExerciseToDay(row.dataset.addName);
    });
}

// ==================== FIRST RUN: STARTER PLANS ====================
// A brand-new account opens on an empty plan, which gives nothing to tap.
// Offered once per account, and only when the server copy is truly empty,
// so an existing user on a new phone never sees it.
const STARTER_PLANS = [
    {
        id: 'ppl', name: 'Push / Pull / Legs', meta: '3 days · chest & shoulders, back, legs',
        dayNames: ['Push', 'Pull', 'Legs'],
        days: [
            ['Bench press', 'Overhead press', 'Incline dumbbell press', 'Lateral raise', 'Triceps pushdown'],
            ['Deadlift', 'Lat pulldown', 'Barbell row', 'Face pull', 'Biceps curl'],
            ['Squat', 'Leg press', 'Romanian deadlift', 'Leg curl', 'Calf raise']
        ]
    },
    {
        id: 'ul', name: 'Upper / Lower', meta: '4 days · upper and lower body, twice a week',
        dayNames: ['Upper', 'Lower', 'Upper', 'Lower'],
        days: [
            ['Bench press', 'Barbell row', 'Overhead press', 'Lat pulldown', 'Biceps curl', 'Triceps pushdown'],
            ['Squat', 'Romanian deadlift', 'Leg press', 'Leg curl', 'Calf raise'],
            ['Incline dumbbell press', 'Seated cable row', 'Dumbbell shoulder press', 'Pull-up', 'Hammer curl', 'Overhead triceps extension'],
            ['Deadlift', 'Bulgarian split squat', 'Leg extension', 'Leg curl', 'Calf raise']
        ]
    },
    {
        id: 'fb', name: 'Full body', meta: '3 days · every muscle group each session',
        dayNames: ['Full body A', 'Full body B', 'Full body C'],
        days: [
            ['Squat', 'Bench press', 'Barbell row', 'Hanging leg raise'],
            ['Deadlift', 'Overhead press', 'Lat pulldown', 'Walking lunge'],
            ['Leg press', 'Incline dumbbell press', 'Seated cable row', 'Dumbbell curl']
        ]
    }
];

function onboardingKey() {
    return currentUser ? 'gymTrackerOnboarded:' + currentUser.uid : null;
}

function isEmptyAccount(raw) {
    if (!raw) return true;
    const has = v => v && typeof v === 'object' && Object.keys(v).length > 0;
    return !has(raw.schedule) && !has(raw.logs) && !has(raw.planHistory);
}

function maybeShowOnboarding(raw) {
    if (onboardingChecked) return;
    onboardingChecked = true;
    const key = onboardingKey();
    if (!key || !isEmptyAccount(raw)) return;
    if (localStorage.getItem(LEGACY_STORAGE_KEY)) return;   // the old-data import offer goes first
    try { if (localStorage.getItem(key)) return; } catch (e) { return; }
    openOnboarding();
}

function openOnboarding() {
    const sheet = document.getElementById('onboardSheet');
    const list = document.getElementById('templateList');
    if (!sheet || !list) return;
    setText('onboardTitle', 'Welcome, ' + firstNameOf(currentUser));
    list.innerHTML = STARTER_PLANS.map(p => `
        <button type="button" class="template-card" data-template="${esc(p.id)}">
            <span class="template-copy">
                <span class="template-name">${esc(p.name)}</span>
                <span class="template-meta">${esc(p.meta)}</span>
            </span>
            <svg class="icon" aria-hidden="true"><use href="#i-arrow-right"/></svg>
        </button>`).join('');
    sheet.hidden = false;
}

function closeOnboarding() {
    const sheet = document.getElementById('onboardSheet');
    if (sheet) sheet.hidden = true;
    const key = onboardingKey();
    try { if (key) localStorage.setItem(key, '1'); } catch (e) { /* storage blocked */ }
}

function applyStarterPlan(templateId) {
    const plan = STARTER_PLANS.find(p => p.id === templateId);
    if (!plan) return;
    // Built here rather than stored: every exercise gets its own id, like one
    // added by hand, and the days line up with Day 1, Day 2, ...
    const base = Date.now();
    const schedule = {};
    plan.days.forEach((names, i) => {
        schedule['day' + (i + 1)] = names.map((name, j) => ({ name, id: base + i * 100 + j }));
    });
    const names = {};
    (plan.dayNames || []).forEach((n, i) => { names['day' + (i + 1)] = n; });
    closeOnboarding();
    replaceSchedule(schedule, names);
    refreshPlanViews();
    selectDay(1);
    switchTab('planner');
    showToast(`${plan.name} is ready. Add or remove exercises any time.`, 3500);
}

function wireOnboarding() {
    const sheet = document.getElementById('onboardSheet');
    if (!sheet) return;
    sheet.addEventListener('click', e => {
        const card = e.target.closest('[data-template]');
        if (card) return applyStarterPlan(card.dataset.template);
        if (e.target === sheet) closeOnboarding();   // tap outside = skip
    });
    const empty = document.getElementById('onboardEmptyBtn');
    if (empty) empty.addEventListener('click', () => {
        closeOnboarding();
        switchTab('planner');
        showToast('Add your first exercise with "Add Exercise".', 3500);
    });
}

// ==================== LEGACY PLANS ====================
// "Start a new plan" snapshots the current schedule into planHistory before it
// is replaced, so an old plan is never lost. Snapshots live in Firebase next to
// schedule/logs and are listed read-only under Profile, where any of them can
// be restored (which first snapshots the plan being replaced).
function getPlanHistory() {
    return cachedData.planHistory || [];
}

function planExerciseCount(schedule) {
    return Object.keys(schedule || {}).reduce((n, k) => n + (schedule[k] || []).length, 0);
}

function archiveCurrentPlan(name) {
    const schedule = getScheduleData();
    if (!planExerciseCount(schedule)) return null;   // nothing worth keeping

    const id = userRef ? userRef.child('planHistory').push().key : 'p' + Date.now().toString(36);
    const entry = { name: name, savedAt: Date.now(), schedule: JSON.parse(JSON.stringify(schedule)) };
    // Strip any client-only fields so the stored copy is plain data.
    Object.keys(entry.schedule).forEach(k => {
        entry.schedule[k] = entry.schedule[k].map(ex => ({ name: String(ex.name), id: ex.id }));
    });
    const names = cleanDayNames(cachedData.dayNames);
    if (Object.keys(names).length) entry.dayNames = names;

    if (!cachedData.planHistory) cachedData.planHistory = [];
    cachedData.planHistory.unshift(Object.assign({ id }, entry));
    writeCache();
    pushUpdate({ ['planHistory/' + id]: entry });
    return id;
}

// `dayNames` is optional: pass an object (even {}) to replace the names too.
function replaceSchedule(schedule, dayNames) {
    cachedData.schedule = schedule;
    const names = dayNames === undefined ? null : cleanDayNames(dayNames);
    if (names) cachedData.dayNames = names;
    writeCache();
    const updates = {};
    for (let d = 1; d <= 7; d++) {
        const list = schedule['day' + d] || [];
        updates['schedule/day' + d] = list.length ? list : null;
        if (names) updates['dayNames/day' + d] = names['day' + d] || null;
    }
    return pushUpdate(updates);
}

function refreshPlanViews() {
    renderDayLabels();
    displayExercisesForDay(currentDay);
    populateExerciseSelect();
    renderWeekStrip();
    updateExercisesToday();
    renderLegacyPlans();
}

async function startNewPlan() {
    const count = planExerciseCount(getScheduleData());
    if (!count) {
        uiAlert('Nothing to save yet', 'Your plan is empty. Add exercises to start your new plan.');
        return;
    }
    const today = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    const name = await uiPrompt({
        title: 'Start a new plan',
        message: 'Your current plan will be kept under Profile → Legacy plans.',
        input: { label: 'Name for the plan you are leaving', value: `Plan until ${today}` },
        okLabel: 'Save plan'
    });
    if (name === null) return;   // cancelled

    archiveCurrentPlan(name.trim() || `Plan until ${today}`);

    const clear = await uiConfirm({
        title: 'Saved to Legacy plans',
        message: 'Clear the plan now so you can build the new one, or keep the current exercises as a starting point?',
        okLabel: 'Clear the plan',
        cancelLabel: 'Keep exercises'
    });
    if (clear) replaceSchedule({}, {});
    refreshPlanViews();
    showToast('Plan saved to Legacy plans');
}

async function restoreLegacyPlan(id) {
    const plan = getPlanHistory().find(p => p.id === id);
    if (!plan) return;
    const ok = await uiConfirm({
        title: `Restore "${plan.name}"?`,
        message: 'It becomes your current plan. Your current plan is saved to Legacy plans first.',
        okLabel: 'Restore'
    });
    if (!ok) return;

    const today = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    archiveCurrentPlan(`Before restoring "${plan.name}" · ${today}`);
    replaceSchedule(JSON.parse(JSON.stringify(plan.schedule)), plan.dayNames || {});
    refreshPlanViews();
    showToast(`"${plan.name}" is now your current plan`);
}

async function deleteLegacyPlan(id) {
    const plan = getPlanHistory().find(p => p.id === id);
    if (!plan) return;
    const ok = await uiConfirm({
        title: `Delete "${plan.name}"?`,
        message: 'It will be removed from Legacy plans. This cannot be undone.',
        okLabel: 'Delete',
        danger: true
    });
    if (!ok) return;
    cachedData.planHistory = getPlanHistory().filter(p => p.id !== id);
    writeCache();
    pushUpdate({ ['planHistory/' + id]: null });
    renderLegacyPlans();
}

function renderLegacyPlans() {
    const list = document.getElementById('legacyPlansList');
    if (!list) return;
    const plans = getPlanHistory();
    if (!plans.length) {
        list.innerHTML = '<p class="card-hint">No saved plans yet. Use <strong>Start a new plan</strong> on the Plan tab to keep your current plan here before changing it.</p>';
        return;
    }
    list.innerHTML = plans.map(p => {
        const days = Object.keys(p.schedule)
            .filter(k => (p.schedule[k] || []).length)
            .sort((a, b) => parseInt(a.slice(3)) - parseInt(b.slice(3)));
        const saved = p.savedAt ? new Date(p.savedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
        const body = days.map(k => `
            <div class="legacy-day">
                <span class="legacy-day-name">Day ${esc(k.slice(3))}</span>
                <span class="legacy-day-list">${p.schedule[k].map(ex => esc(ex.name)).join(' · ')}</span>
            </div>`).join('');
        return `
            <details class="legacy-plan">
                <summary>
                    <span class="exercise-copy">
                        <span class="exercise-name">${esc(p.name)}</span>
                        <span class="exercise-meta">Saved ${esc(saved)} · ${days.length} day${days.length === 1 ? '' : 's'} · ${planExerciseCount(p.schedule)} exercises</span>
                    </span>
                </summary>
                <div class="legacy-body">
                    ${body}
                    <div class="legacy-actions">
                        <button type="button" class="btn btn-ghost btn-sm" data-plan-id="${esc(p.id)}" onclick="restoreLegacyPlan(this.dataset.planId)">Restore as current plan</button>
                        <button type="button" class="btn btn-danger-ghost btn-sm" data-plan-id="${esc(p.id)}" onclick="deleteLegacyPlan(this.dataset.planId)">Delete</button>
                    </div>
                </div>
            </details>`;
    }).join('');
}

// ==================== TAB SWITCHING ====================

// Two nav-button groups point at the same tabs (top nav on desktop, bottom
// nav on mobile — both visible in the DOM at once, CSS decides which shows),
// so active state is driven by a shared data-tab attribute rather than the
// clicked element itself.
function switchTab(tabName) {
    document.querySelectorAll('.tab-content').forEach(tab => {
        tab.classList.toggle('active', tab.id === tabName);
    });
    document.querySelectorAll('[data-tab]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === tabName);
    });

    if (tabName === 'home') {
        updateDashboard();
    } else if (tabName === 'progress') {
        populateExerciseSelect();
        updateCharts(); // re-render now that the canvases are visible/sized
    }
}

// Chart / table view switch inside the progression card
function switchChartView(view) {
    const isTable = view === 'table';
    document.getElementById('viewChart').hidden = isTable;
    document.getElementById('viewTable').hidden = !isTable;
    document.getElementById('viewChartBtn').classList.toggle('active', !isTable);
    document.getElementById('viewTableBtn').classList.toggle('active', isTable);
    if (isTable) {
        renderHistoryTable();
    } else {
        updateCharts();
    }
}

// ==================== PLANNER FUNCTIONALITY ====================

function selectDay(dayNumber) {
    currentDay = dayNumber;

    // Update active pill
    document.querySelectorAll('.day-pill').forEach(btn => {
        btn.classList.toggle('active', parseInt(btn.dataset.day) === dayNumber);
    });

    // Pill text and the card title carry the day's name, if it has one
    renderDayLabels();

    // Display exercises for this day
    displayExercisesForDay(dayNumber);
}

// Adds one exercise to the day being edited. `nameArg` comes from a library
// row; without it the search box's text is used (a custom exercise). The sheet
// stays open so several can be added in a row.
function addExerciseToDay(nameArg) {
    const input = document.getElementById('exerciseName');
    const typed = cleanExerciseName(nameArg != null ? nameArg : (input ? input.value : ''));

    if (!typed) {
        uiAlert('Name needed', 'Search for an exercise or type a name first.');
        return;
    }
    // Same exercise, same spelling: "bench press" joins "Bench press" rather
    // than starting a separate history in the charts.
    const exerciseName = canonicalExerciseName(typed);

    const schedule = getScheduleData();
    const dayKey = `day${currentDay}`;
    const exercises = (schedule[dayKey] || []).slice();
    if (exercises.some(ex => ex && normName(ex.name) === normName(exerciseName))) {
        showToast(`${exerciseName} is already on Day ${currentDay}`);
        return;
    }

    exercises.push({ name: exerciseName, id: Date.now() });

    saveScheduleDay(currentDay, exercises);
    if (input) input.value = '';
    displayExercisesForDay(currentDay);
    populateExerciseSelect();
    renderHero(); // exercise count may have changed for the day currently shown on Home
    renderWeekStrip();
    renderLibrary();
    showToast(`Added ${exerciseName} to Day ${currentDay}`);
}

function displayExercisesForDay(dayNumber) {
    const schedule = getScheduleData();
    const dayKey = `day${dayNumber}`;
    const exercises = schedule[dayKey] || [];

    const container = document.getElementById('exercisesList');

    if (exercises.length === 0) {
        container.innerHTML = `
            <p class="empty-state">
                <svg class="icon" aria-hidden="true"><use href="#i-list"/></svg>
                Nothing planned for this day yet. Tap "Add Exercise" above.
            </p>`;
        return;
    }

    const last = exercises.length - 1;
    // ids are numbers for new exercises but may be strings in older data;
    // JSON keeps either type intact inside the onclick attribute.
    container.innerHTML = exercises.map((exercise, idx) => { const idArg = esc(JSON.stringify(exercise.id)); return `
        <div class="exercise-card plan-row" data-ex-id="${exercise.id}">
            <div class="exercise-main">
                <span class="exercise-index">${idx + 1}</span>
                <button type="button" class="plan-name" title="Rename" aria-label="Rename ${esc(exercise.name)}"
                        onclick="renameExercise(${dayNumber}, ${idArg})">
                    <span class="plan-name-text">${esc(exercise.name)}</span>
                    <svg class="icon" aria-hidden="true"><use href="#i-edit"/></svg>
                </button>
            </div>
            <div class="plan-row-actions">
                <button class="icon-btn icon-btn-plain" type="button" data-move="up" aria-label="Move ${esc(exercise.name)} up"
                        onclick="moveExercise(${dayNumber}, ${idArg}, -1)" ${idx === 0 ? 'disabled' : ''}>
                    <svg class="icon" aria-hidden="true"><use href="#i-up"/></svg>
                </button>
                <button class="icon-btn icon-btn-plain" type="button" data-move="down" aria-label="Move ${esc(exercise.name)} down"
                        onclick="moveExercise(${dayNumber}, ${idArg}, 1)" ${idx === last ? 'disabled' : ''}>
                    <svg class="icon" aria-hidden="true"><use href="#i-down"/></svg>
                </button>
                <button class="icon-btn" type="button" aria-label="Delete ${esc(exercise.name)}"
                        onclick="deleteExercise(${dayNumber}, ${idArg})">
                    <svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg>
                </button>
            </div>
        </div>
    `; }).join('');
}

function deleteExercise(day, exerciseId) {
    const schedule = getScheduleData();
    const dayKey = `day${day}`;
    const exercises = (schedule[dayKey] || []).filter(ex => ex.id !== exerciseId);

    saveScheduleDay(day, exercises);
    displayExercisesForDay(day);
    populateExerciseSelect();
    renderHero(); // the day's exercise mix may have changed, so its image/count might too
    renderWeekStrip();
}

// ==================== DAY NAMES & PLAN EDITING ====================
// Optional names for training days ("Push", "Legs"), stored per account at
// dayNames/dayN. "Day N" stays in front so the numbering never gets lost.
const DAY_NAME_MAX = 24;

function cleanDayNames(raw) {
    const out = {};
    if (raw && typeof raw === 'object') {
        Object.keys(raw).forEach(k => {
            const v = raw[k];
            if (/^day[1-7]$/.test(k) && typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, DAY_NAME_MAX);
        });
    }
    return out;
}

function dayName(n) {
    const names = (cachedData && cachedData.dayNames) || {};
    return typeof names['day' + n] === 'string' ? names['day' + n] : '';
}

function dayLabel(n) {
    const name = dayName(n);
    return name ? `Day ${n} · ${name}` : `Day ${n}`;
}

function renderDayLabels() {
    document.querySelectorAll('.day-pill').forEach(btn => {
        btn.textContent = dayLabel(parseInt(btn.dataset.day, 10));
    });
    setText('selectedDayName', dayLabel(currentDay));
    const btn = document.getElementById('renameDayBtn');
    if (btn) btn.setAttribute('aria-label', `Name Day ${currentDay}`);
}

async function renameDay(n) {
    n = n || currentDay;
    const value = await uiPrompt({
        title: `Name Day ${n}`,
        message: 'A short name such as Push, Legs or Upper body. Leave it empty to remove the name.',
        input: { label: 'Day name', value: dayName(n), placeholder: 'e.g. Push', maxLength: DAY_NAME_MAX },
        okLabel: 'Save name'
    });
    if (value === null) return;   // cancelled
    const name = value.replace(/\s+/g, ' ').trim().slice(0, DAY_NAME_MAX);
    if (name === dayName(n)) return;

    if (!cachedData.dayNames) cachedData.dayNames = {};
    if (name) cachedData.dayNames['day' + n] = name;
    else delete cachedData.dayNames['day' + n];
    writeCache();
    pushUpdate({ ['dayNames/day' + n]: name || null });

    renderDayLabels();
    renderWeekStrip();
    renderHero();
    showToast(name ? `Day ${n} is now called ${name}` : `Day ${n} no longer has a name`);
}

// Swap an exercise with its neighbour. Order is the array order, so this is
// one write of that day's list.
function moveExercise(day, exerciseId, dir) {
    const list = (getScheduleData()['day' + day] || []).slice();
    const i = list.findIndex(ex => ex && ex.id === exerciseId);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];

    saveScheduleDay(day, list);
    displayExercisesForDay(day);
    populateExerciseSelect();
    updateExercisesToday();

    // Keep keyboard focus on the moved row's arrow; if it hit the end of the
    // list, the opposite arrow is the one still usable.
    const row = document.querySelector(`#exercisesList [data-ex-id="${CSS.escape(String(exerciseId))}"]`);
    if (row) {
        const same = row.querySelector(dir < 0 ? '[data-move="up"]' : '[data-move="down"]');
        const other = row.querySelector(dir < 0 ? '[data-move="down"]' : '[data-move="up"]');
        (same && !same.disabled ? same : other) && (same && !same.disabled ? same : other).focus();
    }
}

// Rename one exercise in the plan. Logs are tied to the name, so when the same
// name appears on other days or in past logs, offer to rename those too.
async function renameExercise(day, exerciseId) {
    const list = (getScheduleData()['day' + day] || []).slice();
    const idx = list.findIndex(ex => ex && ex.id === exerciseId);
    if (idx < 0) return;
    const oldName = String(list[idx].name);

    const value = await uiPrompt({
        title: 'Rename exercise',
        input: { label: 'Exercise name', value: oldName, maxLength: 120 },
        okLabel: 'Rename'
    });
    if (value === null) return;
    const typed = cleanExerciseName(value);
    if (!typed) { uiAlert('Name needed', 'Type a name for the exercise.'); return; }
    if (typed === oldName) return;

    // A case-only fix keeps what was typed; otherwise reuse an existing
    // spelling so "leg press" joins "Leg press" instead of splitting history.
    const newName = normName(typed) === normName(oldName) ? typed : canonicalExerciseName(typed);
    if (list.some((ex, i) => i !== idx && ex && normName(ex.name) === normName(newName))) {
        showToast(`${newName} is already on Day ${day}`);
        return;
    }

    const schedule = getScheduleData();
    const sameName = ex => ex && normName(ex.name) === normName(oldName);
    const otherDays = [];
    for (let d = 1; d <= 7; d++) {
        if (d !== day && (schedule['day' + d] || []).some(sameName)) otherDays.push(d);
    }
    const logs = getLogsData().filter(l => l && normName(l.exercise) === normName(oldName));

    let everywhere = false;
    if (otherDays.length || logs.length) {
        const where = [];
        if (otherDays.length) where.push('on ' + otherDays.map(d => 'Day ' + d).join(', '));
        if (logs.length) where.push(`in ${logs.length} logged session${logs.length === 1 ? '' : 's'}`);
        everywhere = await uiConfirm({
            title: 'Rename everywhere?',
            message: `${oldName} is also ${where.join(' and ')}. Rename it there too, so its history and charts stay together?`,
            okLabel: 'Rename everywhere',
            cancelLabel: 'Only this day'
        });
    }

    const updates = {};
    list[idx] = Object.assign({}, list[idx], { name: newName });
    cachedData.schedule['day' + day] = list;
    updates['schedule/day' + day] = list;

    if (everywhere) {
        otherDays.forEach(d => {
            const other = schedule['day' + d].map(ex => sameName(ex) ? Object.assign({}, ex, { name: newName }) : ex);
            cachedData.schedule['day' + d] = other;
            updates['schedule/day' + d] = other;
        });
        logs.forEach(l => {
            l.exercise = newName;
            updates['logs/' + l.id + '/exercise'] = newName;
        });
    }
    writeCache();
    pushUpdate(updates);

    refreshPlanViews();
    renderHero();
    if (everywhere && logs.length) { updateCharts(); renderStats(); }
    showToast(`Renamed to ${newName}`);
}

// ==================== DASHBOARD FUNCTIONALITY ====================

function updateDashboard() {
    renderStats();
    updateExercisesToday();
    populateExerciseSelect();
    updateCharts(); // also refreshes the table twin
    renderWeekStrip();
}

function updateExercisesToday() {
    const sessionDate = document.getElementById('sessionDate').value;
    const sessionDay = parseInt(document.getElementById('sessionDay').value) || 1;
    const sessionNumber = parseInt(document.getElementById('sessionNumber').value) || 1;
    const logs = getLogsData();

    const schedule = getScheduleData();
    const dayKey = `day${sessionDay}`;
    const exercises = schedule[dayKey] || [];

    const container = document.getElementById('exercisesToday');
    // The open form may be sitting inside the list; move it out before the
    // list is rebuilt, and put it back under its card afterwards.
    parkLogForm();

    const sessionDelta = computeSessionDelta(sessionDay, sessionNumber);
    renderVsLastStat(sessionDelta, sessionDay);

    if (!exercises || exercises.length === 0) {
        container.innerHTML = `
            <p class="empty-state">
                <svg class="icon" aria-hidden="true"><use href="#i-list"/></svg>
                No exercises planned for day ${sessionDay}. Add some in Plan.
            </p>`;
        placeLogForm();
        renderHero();
        return;
    }

    container.innerHTML = exercises.map(exercise => {
        const exerciseName = exercise.name;
        // Scoped by session number too — otherwise logging session 1 marked
        // session 2 as already done.
        const sessionLogs = logs.filter(log =>
            log.date === sessionDate &&
            log.exercise === exerciseName &&
            (parseInt(log.sessionNumber) || 1) === sessionNumber
        );
        const completed = sessionLogs.length > 0;
        const totalReps = completed ? repsOf(sessionLogs[0]) : 0;
        const vs = sessionDelta.perExercise[exerciseName];
        const vsText = !vs ? '' : ` · <span class="${vs.delta > 0 ? 'vs-up' : vs.delta < 0 ? 'vs-down' : 'vs-same'}">`
            + `${vs.delta > 0 ? '+' : vs.delta < 0 ? '−' : '±'}${Math.abs(vs.delta)} vs last</span>`;
        // The name rides in a data attribute so quotes in it can't break the handler.
        return `
            <div class="exercise-card is-clickable ${completed ? 'completed' : ''}"
                 data-exercise="${esc(exerciseName)}"
                 onclick="selectExerciseForLogging(this.dataset.exercise, '${sessionDate}', ${sessionDay}, ${sessionNumber})">
                <div class="exercise-main">
                    <span class="exercise-badge"><svg class="icon" aria-hidden="true"><use href="#i-${completed ? 'check' : 'circle'}"/></svg></span>
                    <div class="exercise-copy">
                        <span class="exercise-name">${esc(exerciseName)}</span>
                        <span class="exercise-meta">${completed ? totalReps + ' reps' + vsText : 'Not logged'}</span>
                    </div>
                </div>
            </div>
        `;
    }).join('');

    placeLogForm();
    renderHero();
}

// ----------------- Inline log form -----------------
// There is one #logForm. It opens directly under the exercise card that was
// tapped and goes back to its original spot (marked by a comment node) when
// closed or before the list re-renders, so innerHTML never destroys it.
let logFormHome = null;

function parkLogForm() {
    const form = document.getElementById('logForm');
    if (!form) return;
    if (!logFormHome) {
        logFormHome = document.createComment('log form home');
        form.parentNode.insertBefore(logFormHome, form);
    }
    if (form.previousSibling !== logFormHome) logFormHome.parentNode.insertBefore(form, logFormHome.nextSibling);
}

function placeLogForm() {
    const form = document.getElementById('logForm');
    if (!form) return;
    document.querySelectorAll('#exercisesToday .exercise-card.is-open').forEach(c => c.classList.remove('is-open'));
    if (form.hidden || !currentExerciseForLogging) return parkLogForm();

    const card = Array.from(document.querySelectorAll('#exercisesToday .exercise-card'))
        .find(c => c.dataset.exercise === currentExerciseForLogging.name);
    if (!card) return parkLogForm();
    parkLogForm(); // make sure the home marker exists before moving it away
    card.classList.add('is-open');
    card.after(form);
}

function closeLogForm() {
    const form = document.getElementById('logForm');
    if (form) form.hidden = true;
    currentExerciseForLogging = null;
    placeLogForm();
}

function selectExerciseForLogging(exerciseName, date, dayNumber, sessionNumber) {
    const form = document.getElementById('logForm');
    // Tapping the open exercise again folds it away.
    if (form && !form.hidden && currentExerciseForLogging && currentExerciseForLogging.name === exerciseName) {
        closeLogForm();
        return;
    }

    currentExerciseForLogging = { name: exerciseName, date: date, day: dayNumber, sessionNumber: sessionNumber };

    // Show log form under the tapped exercise
    form.hidden = false;
    setText('logFormTitle', exerciseName);
    setText('logMessage', '');
    placeLogForm();
    const card = document.querySelector('#exercisesToday .exercise-card.is-open');
    if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });

    // Populate session day & number inputs
    const dayInput = document.getElementById('sessionDay');
    if (dayInput) dayInput.value = dayNumber || dayInput.value;
    const sessionNumberInput = document.getElementById('sessionNumber');
    if (sessionNumberInput) sessionNumberInput.value = sessionNumber || sessionNumberInput.value;

    loadLogIntoForm(date, exerciseName, sessionNumber);
}

// The single answer to "what should the form show for this date/exercise/session".
// Used on first open AND whenever the date or session number changes underneath
// an already-open form. Previously this logic was duplicated, which is exactly
// why the date path never got it: changing the date left the previous day's
// sets on screen.
function loadLogIntoForm(date, exerciseName, sessionNumber) {
    const wanted = parseInt(sessionNumber) || 1;
    const existing = getLogsData().find(log =>
        log.date === date &&
        log.exercise === exerciseName &&
        (parseInt(log.sessionNumber) || 1) === wanted
    );

    if (existing) {
        // Older logs have one weight for the whole session: show it on every set.
        renderSetsForLog(existing.sets || [], typeof existing.weight === 'number' ? existing.weight : null);
        document.getElementById('sessionName').value = existing.sessionName || '';
        setText('logMessage', `Showing your saved session for ${formatDate(date)}.`);
    } else {
        renderSetsForLog([]); // one empty row
        document.getElementById('sessionName').value = '';
        setText('logMessage', `Nothing logged for ${formatDate(date)} yet.`);
    }

    // Deleting only makes sense when there is something saved to delete.
    const deleteBtn = document.getElementById('deleteLogBtn');
    if (deleteBtn) deleteBtn.hidden = !existing;

    renderLastTime(exerciseName, date, wanted, !existing);
    return !!existing;
}

// ----------------- "Last time" hint -----------------
// The most recent session of this exercise before the one being edited
// (earlier date, or the same date with a lower session number).
function previousLogOf(exerciseName, date, sessionNumber) {
    const before = l => l.date < date || (l.date === date && (parseInt(l.sessionNumber) || 1) < sessionNumber);
    return getLogsData()
        .filter(l => l.exercise === exerciseName && l.date && before(l))
        .sort((a, b) => (a.date === b.date
            ? (parseInt(a.sessionNumber) || 1) - (parseInt(b.sessionNumber) || 1)
            : (a.date < b.date ? -1 : 1)))
        .pop() || null;
}

// "12×85 / 10×85" when sets carry weights; older logs: "12 / 10 / 10 @ 85 kg".
function describeSets(log) {
    const sets = Array.isArray(log.sets) ? log.sets : [];
    if (!sets.length) return repsOf(log) + ' reps';
    if (sets.some(st => st && typeof st.weight === 'number')) return sets.map(formatSetWithWeight).join(' / ');
    const text = sets.map(formatSet).join(' / ');
    return typeof log.weight === 'number' ? `${text} @ ${fmtWeightUnit(log.weight)}` : text;
}

let lastTimeLog = null;

function renderLastTime(exerciseName, date, sessionNumber, canCopy) {
    const box = document.getElementById('lastTime');
    if (!box) return;
    lastTimeLog = previousLogOf(exerciseName, date, sessionNumber);
    box.hidden = !lastTimeLog;
    if (!lastTimeLog) return;
    setText('lastTimeLabel', 'Last time · ' + formatDate(lastTimeLog.date));
    setText('lastTimeSets', describeSets(lastTimeLog));
    const btn = document.getElementById('copyLastBtn');
    if (btn) {
        btn.hidden = !canCopy;
        btn.setAttribute('aria-label', 'Copy sets from ' + formatDate(lastTimeLog.date));
    }
}

// Fills the rows with last time's reps and weights, ready to adjust and save.
function copyLastTime() {
    if (!lastTimeLog) return;
    renderSetsForLog(lastTimeLog.sets || [], typeof lastTimeLog.weight === 'number' ? lastTimeLog.weight : null);
    updateTotalFromUI();
    setText('logMessage', 'Copied from ' + formatDate(lastTimeLog.date) + '. Adjust anything that changed, then save.');
}

// ==================== DELETING A LOGGED SESSION ====================
// Without this there is no way to take a session back out of the totals and
// charts. Correcting a session in place works (saving reuses the existing key),
// but a session logged against the wrong exercise, date or session number can
// only be removed — and clearing every set row and saving is refused, since a
// saved session must have at least one set. So bad numbers would stay forever.

// The single delete path. Both entry points resolve a log id and come here, so
// the cache write, the remote write and the re-render can never drift apart.
//
// The remote write is `null` at the log's own path — a scoped delete, not a
// rewrite of the list, so it cannot disturb a sibling session. Note this needs
// no database-rules change: RTDB skips .validate when newData is null, so the
// logs/$logId shape rule does not reject a removal.
async function deleteLogById(logId) {
    const found = cachedData.logs.find(log => log.id === logId);
    if (!found) return false;

    const confirmed = await uiConfirm({
        title: `Delete ${found.exercise}, ${formatDate(found.date)}?`,
        message: 'It will be removed from your totals, charts and history. This cannot be undone.',
        okLabel: 'Delete',
        danger: true
    });
    if (!confirmed) return false;
    const index = cachedData.logs.findIndex(log => log.id === logId);
    if (index === -1) return false;
    const log = cachedData.logs[index];

    cachedData.logs.splice(index, 1);
    writeCache();
    pushUpdate({ ['logs/' + logId]: null });

    // If the open form was pointing at the session just deleted, close it —
    // leaving it up would invite a save that silently recreates the log.
    if (currentExerciseForLogging
        && currentExerciseForLogging.name === log.exercise
        && currentExerciseForLogging.date === log.date) {
        closeLogForm();
    }

    // Everything derived from logs has to be recomputed, not just the list:
    // the exercise row's logged marker, the stats tiles, the hero and ring,
    // the exercise dropdown, and the chart plus its table twin.
    updateExercisesToday();
    renderStats();
    renderGreeting();   // the streak can change when a session goes away
    populateExerciseSelect();
    updateCharts();     // also refreshes renderHistoryTable()
    return true;
}

// The log form's own button. Resolves whatever the visible date / exercise /
// session number currently point at, then hands off. The history table on
// Progress calls deleteLogById directly, since a row already knows its id.
function deleteLoggedSession() {
    if (!currentExerciseForLogging || !currentExerciseForLogging.name) return;

    const date = document.getElementById('sessionDate').value;
    const sessionNumber = parseInt(document.getElementById('sessionNumber').value) || 1;
    const name = currentExerciseForLogging.name;

    const existing = getLogsData().find(log =>
        log.date === date &&
        log.exercise === name &&
        (parseInt(log.sessionNumber) || 1) === sessionNumber
    );
    if (existing) deleteLogById(existing.id);
}

// Changing the date must re-point the open form at the new day, not just
// relabel it. Without re-pointing, a save went to the previously selected date
// and silently overwrote it.
// Picks the session number for the selected day + date so it never has to be
// typed: if that day was already logged on this date, keep working in that
// session; otherwise it is one more than the highest session ever logged for
// the day (1 if the day is new). The field stays editable afterwards.
function autoSetSessionNumber() {
    const input = document.getElementById('sessionNumber');
    if (!input) return;
    const day = parseInt(document.getElementById('sessionDay').value) || 1;
    const date = document.getElementById('sessionDate').value;
    const dayLogs = getLogsData().filter(log => parseInt(log.day) === day);

    const sameDate = dayLogs.filter(log => log.date === date);
    const maxOf = list => list.reduce((m, log) => Math.max(m, parseInt(log.sessionNumber) || 1), 0);

    input.value = sameDate.length ? maxOf(sameDate) : maxOf(dayLogs) + 1;
}

function handleSessionDateChange() {
    const date = document.getElementById('sessionDate').value;
    if (!date) return;

    autoSetSessionNumber();

    updateExercisesToday();   // refresh the logged/not-logged markers for the new day

    if (!currentExerciseForLogging || !currentExerciseForLogging.name) return;
    currentExerciseForLogging.date = date;
    loadLogIntoForm(date, currentExerciseForLogging.name, currentExerciseForLogging.sessionNumber);
}

function logExercise() {
    if (!currentExerciseForLogging) return;

    // Collect session day
    const sessionDay = parseInt(document.getElementById('sessionDay').value) || null;

    // Collect sets
    const sets = [];
    let invalidSet = 0;
    let invalidWeight = 0;
    document.querySelectorAll('#setsLogContainer .set-row').forEach((row, i) => {
        const repsInput = row.querySelector('.set-reps');
        const weightInput = row.querySelector('.set-weight');
        if (!repsInput.value.trim()) return;   // a blank row is ignored, weight and all
        const parsed = parseSetInput(repsInput.value);
        if (!parsed) { if (!invalidSet) invalidSet = i + 1; return; }
        const w = parseWeightInput(weightInput ? weightInput.value : '');
        if (!w.ok) { if (!invalidWeight) invalidWeight = i + 1; return; }
        if (w.value != null) parsed.weight = w.value;
        sets.push(parsed);
    });

    if (invalidSet) {
        uiAlert(`Check set ${invalidSet}`, 'Enter reps as a number like 10, or a drop set like 6+2.');
        return;
    }
    if (invalidWeight) {
        uiAlert(`Check set ${invalidWeight}`, `Enter the weight in ${weightUnit()}, like 40 or 42.5 (up to ${fmtWeightUnit(MAX_SET_WEIGHT)}).`);
        return;
    }

    if (sets.length === 0) {
        uiAlert('No sets yet', 'Add at least one set with reps before saving.');
        return;
    }

    const sessionNameValue = document.getElementById('sessionName').value.trim();

    // Read the date and session number from the visible inputs, not from the
    // values captured when the row was tapped. Anything else risks saving to
    // whatever was selected earlier — which is how editing after changing the
    // date silently overwrote the wrong day.
    const curSessionNumber = parseInt(document.getElementById('sessionNumber').value) || 1;
    const curDate = document.getElementById('sessionDate').value || currentExerciseForLogging.date;

    const newLog = sanitizeLog({
        exercise: currentExerciseForLogging.name,
        date: curDate,
        day: sessionDay,
        sessionNumber: curSessionNumber,
        sessionName: sessionNameValue || null,
        sets: sets
    });

    // Reuse the existing key for this exercise/date/session so re-logging updates
    // in place instead of leaving an orphan behind.
    const logs = getLogsData();
    const existing = logs.find(log =>
        log.date === newLog.date &&
        log.exercise === newLog.exercise &&
        (parseInt(log.sessionNumber) || 1) === curSessionNumber
    );
    const logId = existing ? existing.id : newLogId();

    if (existing) {
        Object.keys(existing).forEach(k => { if (k !== 'id') delete existing[k]; });
        Object.assign(existing, newLog);
    } else {
        cachedData.logs.push(Object.assign({ id: logId }, newLog));
    }
    writeCache();
    pushUpdate({ ['logs/' + logId]: newLog });

    // Keep the tracked selection pointing at what was just written.
    currentExerciseForLogging.date = curDate;
    currentExerciseForLogging.sessionNumber = curSessionNumber;

    // There is now a saved session at this position, so it can be deleted
    // (and there is nothing left to copy into).
    const deleteBtn = document.getElementById('deleteLogBtn');
    if (deleteBtn) deleteBtn.hidden = false;
    const copyBtn = document.getElementById('copyLastBtn');
    if (copyBtn) copyBtn.hidden = true;

    // Compare with next session for the same exercise (chronological)
    const comparison = compareWithNextSession(Object.assign({ id: logId }, newLog), getLogsData());

    // Refresh UI
    updateExercisesToday();
    renderStats();
    populateExerciseSelect();
    updateCharts();

    document.getElementById('logMessage').textContent = 'Saved. ' + (comparison || 'No next session to compare.');
    // Fold the form away, unless another exercise was opened in the meantime.
    const savedFor = currentExerciseForLogging;
    setTimeout(() => { if (currentExerciseForLogging === savedFor) closeLogForm(); }, 800);
}

// ----------------- Sets UI Helpers -----------------
function setupSetsLogUI() {
    const addBtn = document.getElementById('addSetLogBtn');
    // A new set starts at the previous set's weight: most sets repeat it.
    if (addBtn) addBtn.addEventListener('click', (e) => {
        e.preventDefault();
        const weights = document.querySelectorAll('#setsLogContainer .set-row .set-weight');
        const last = weights.length ? weights[weights.length - 1].value : '';
        addSetLogRow('', last);
        const rows = document.querySelectorAll('#setsLogContainer .set-row .set-reps');
        if (rows.length) rows[rows.length - 1].focus();
    });

    const saveBtn = document.getElementById('saveLogBtn');
    if (saveBtn) saveBtn.addEventListener('click', (e) => { e.preventDefault(); logExercise(); });

    const deleteBtn = document.getElementById('deleteLogBtn');
    if (deleteBtn) deleteBtn.addEventListener('click', (e) => { e.preventDefault(); deleteLoggedSession(); });

    const copyBtn = document.getElementById('copyLastBtn');
    if (copyBtn) copyBtn.addEventListener('click', (e) => { e.preventDefault(); copyLastTime(); });

    // Ensure at least one set row exists
    renderSetsForLog([]);
}

function addSetLogRow(reps, weight) {
    const container = document.getElementById('setsLogContainer');
    const idx = container.querySelectorAll('.set-row').length + 1;
    const row = document.createElement('div');
    row.className = 'set-row';

    const label = document.createElement('div');
    label.className = 'set-label';
    label.textContent = `Set ${idx}`;

    const repsInput = document.createElement('input');
    // Text, not number: a drop set is typed as "6+2". The phone keypad
    // ("tel") is numeric but still has a + key.
    repsInput.type = 'text';
    repsInput.inputMode = 'tel';
    repsInput.autocomplete = 'off';
    repsInput.placeholder = 'Reps or 6+2';
    repsInput.className = 'set-reps';
    repsInput.setAttribute('aria-label', `Set ${idx} reps`);
    repsInput.value = reps || '';
    repsInput.addEventListener('input', updateTotalFromUI);
    repsInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            logExercise();
        }
    });

    const weightInput = document.createElement('input');
    weightInput.type = 'text';
    weightInput.inputMode = 'decimal';
    weightInput.autocomplete = 'off';
    weightInput.placeholder = weightUnit();
    weightInput.className = 'set-weight';
    weightInput.setAttribute('aria-label', `Set ${idx} weight in ${weightUnit()}`);
    weightInput.value = weight == null ? '' : String(weight);
    weightInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            logExercise();
        }
    });

    // Trash rather than a bare ×: × reads as "close/dismiss", trash reads as
    // "delete this row", which is what it does.
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'icon-btn set-remove';
    removeBtn.setAttribute('aria-label', `Delete set ${idx}`);
    removeBtn.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg>';
    removeBtn.addEventListener('click', (e) => {
        e.preventDefault();
        row.remove();
        updateSetRowControls();
        updateTotalFromUI();
    });

    row.appendChild(label);
    row.appendChild(repsInput);
    row.appendChild(weightInput);
    row.appendChild(removeBtn);

    container.appendChild(row);
    updateSetRowControls();
    updateTotalFromUI();
}

// fallbackWeight: an older log's single session weight, for sets without their own.
function renderSetsForLog(setsArray, fallbackWeight) {
    const container = document.getElementById('setsLogContainer');
    container.innerHTML = '';
    if (!setsArray || setsArray.length === 0) {
        addSetLogRow();
        return;
    }
    setsArray.forEach(s => addSetLogRow(formatSet(s), fmtWeight(s && typeof s.weight === 'number' ? s.weight : fallbackWeight)));
    updateSetRowControls();
}

// Renumbers rows after a deletion and keeps the delete buttons honest: a saved
// session must have at least one set, so the last remaining row can't be
// deleted. Disabling it says so, rather than letting the tap fail silently or
// leaving an empty form with nothing to fill in.
function updateSetRowControls() {
    const rows = document.querySelectorAll('#setsLogContainer .set-row');
    const onlyOne = rows.length <= 1;

    rows.forEach((row, i) => {
        const label = row.querySelector('.set-label');
        if (label) label.textContent = `Set ${i + 1}`;
        const reps = row.querySelector('.set-reps');
        if (reps) reps.setAttribute('aria-label', `Set ${i + 1} reps`);
        const kg = row.querySelector('.set-weight');
        if (kg) kg.setAttribute('aria-label', `Set ${i + 1} weight in ${weightUnit()}`);

        const removeBtn = row.querySelector('.set-remove');
        if (removeBtn) {
            removeBtn.setAttribute('aria-label', `Delete set ${i + 1}`);
            removeBtn.disabled = onlyOne;
            removeBtn.title = onlyOne ? 'A session needs at least one set' : `Delete set ${i + 1}`;
        }
    });
}

function updateTotalFromUI() {
    const total = computeTotalRepsFromLogRows();
    const el = document.getElementById('totalRepsDisplay');
    if (el) el.textContent = `Total reps: ${total}`;
}

function handleSessionNumberChange() {
    const sessionNumber = parseInt(document.getElementById('sessionNumber').value) || 1;

    // If a specific exercise is open for logging, load that session's saved log (if any), otherwise clear form
    if (!currentExerciseForLogging || !currentExerciseForLogging.name) {
        // nothing to load
        return;
    }

    // Re-point the form at the new session. This was missing too: it loaded
    // session 2's sets but a save still went to session 1.
    currentExerciseForLogging.sessionNumber = sessionNumber;
    loadLogIntoForm(currentExerciseForLogging.date, currentExerciseForLogging.name, sessionNumber);
}

function computeTotalRepsFromLogRows() {
    let total = 0;
    document.querySelectorAll('#setsLogContainer .set-row .set-reps').forEach(inp => {
        total += setTotal(parseSetInput(inp.value));
    });
    return total;
}

// ----------------- Comparison -----------------
function compareWithNextSession(currentLog, allLogs) {
    // Find logs for same exercise and sort by date
    const same = allLogs.filter(l => l.exercise === currentLog.exercise).sort((a, b) => parseDateKey(a.date) - parseDateKey(b.date));
    const idx = same.findIndex(l => l.date === currentLog.date && (l.totalReps === currentLog.totalReps || JSON.stringify(l.sets) === JSON.stringify(currentLog.sets)));
    if (idx === -1) return null;

    const next = same[idx + 1];
    if (!next) return null;

    const diff = next.totalReps - currentLog.totalReps;
    if (diff > 0) return `Next session (on ${next.date}) is +${diff} reps compared to this session.`;
    if (diff < 0) return `Next session (on ${next.date}) is ${diff} reps (fewer) compared to this session.`;
    return `Next session (on ${next.date}) has the same total reps.`;
}

// ==================== SUMMARY STATS ====================

// A "session" is one date + session number, regardless of how many
// exercises were logged inside it.
function sessionKeyOf(log) {
    return `${log.date}|${parseInt(log.sessionNumber) || 1}`;
}

function deltaMarkup(diff, suffix, period) {
    if (!diff) return `No change vs ${period}`;
    const up = diff > 0;
    // Icon + label, so direction never rests on colour alone.
    return `<span class="${up ? 'up' : 'down'}">`
        + `<svg class="icon" aria-hidden="true"><use href="#i-${up ? 'up' : 'down'}"/></svg>`
        + `${up ? '+' : '−'}${compactNumber(Math.abs(diff))}${suffix}</span> vs ${period}`;
}

// ----------------- vs last session -----------------
// Compares the selected session (training day + session no.) with the last time
// each exercise was done on that same training day — however long ago that was.
// Only exercises logged in both count, so skipping one never reads as a drop.
function computeSessionDelta(day, sessionNumber) {
    const dayLogs = getLogsData().filter(l => parseInt(l.day) === day);
    const sessionOf = l => parseInt(l.sessionNumber) || 1;
    const current = dayLogs.filter(l => sessionOf(l) === sessionNumber);

    const perExercise = {};
    let total = 0;
    let compared = 0;
    current.forEach(log => {
        const prev = dayLogs
            .filter(l => l.exercise === log.exercise && sessionOf(l) < sessionNumber)
            .sort((a, b) => sessionOf(b) - sessionOf(a) || (b.date > a.date ? 1 : -1))[0];
        if (!prev) return;
        const delta = repsOf(log) - repsOf(prev);
        perExercise[log.exercise] = { delta, prevDate: prev.date, prevSession: sessionOf(prev) };
        total += delta;
        compared++;
    });

    // For the empty state: when this training day was last trained.
    const earlier = dayLogs.filter(l => sessionOf(l) < sessionNumber);
    const lastSession = earlier.length ? Math.max(...earlier.map(sessionOf)) : null;
    const lastLogs = earlier.filter(l => sessionOf(l) === lastSession);
    const last = lastLogs.length
        ? { session: lastSession, date: lastLogs.map(l => l.date).sort().pop(), reps: lastLogs.reduce((s, l) => s + repsOf(l), 0) }
        : null;

    return { perExercise, total, compared, logged: current.length, last };
}

function renderVsLastStat(d, day) {
    const el = document.getElementById('statVsLast');
    if (!el) return;
    const card = el.closest('.stat');
    card.classList.remove('stat-up', 'stat-down');

    if (d.compared) {
        const sign = d.total > 0 ? '+' : d.total < 0 ? '−' : '';
        el.innerHTML = `${sign}${Math.abs(d.total)}<span class="unit">reps</span>`;
        if (d.total > 0) card.classList.add('stat-up');
        if (d.total < 0) card.classList.add('stat-down');
        setText('statVsLastFoot', `Day ${day} · ${d.compared} exercise${d.compared === 1 ? '' : 's'} compared`);
        return;
    }
    el.textContent = '—';
    if (d.last) {
        setText('statVsLastFoot', `Day ${day} last time: ${d.last.reps} reps (${formatDate(d.last.date)})`);
    } else {
        setText('statVsLastFoot', d.logged ? `First time logging day ${day}` : `No earlier day ${day} session`);
    }
}

// Consecutive Monday-based weeks with at least one logged session, counted
// back from this week (or last week, so a fresh week doesn't read as broken).
function trainingStreakWeeks(logs) {
    const weeks = new Set();
    logs.forEach(log => {
        const d = parseDateKey(log.date);
        if (isNaN(d)) return;
        d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
        weeks.add(toDateKey(d));
    });
    if (weeks.size === 0) return 0;

    const cursor = new Date();
    cursor.setHours(0, 0, 0, 0);
    cursor.setDate(cursor.getDate() - ((cursor.getDay() + 6) % 7));
    if (!weeks.has(toDateKey(cursor))) {
        cursor.setDate(cursor.getDate() - 7); // allow the current week to still be empty
        if (!weeks.has(toDateKey(cursor))) return 0;
    }

    let streak = 0;
    while (weeks.has(toDateKey(cursor))) {
        streak++;
        cursor.setDate(cursor.getDate() - 7);
    }
    return streak;
}

function renderStats() {
    const logs = getLogsData();

    if (logs.length === 0) {
        ['statSessions', 'statReps', 'statBest', 'statStreak'].forEach(id => setText(id, '—'));
        setText('statSessionsFoot', 'Nothing logged yet');
        setText('statRepsFoot', 'Nothing logged yet');
        setText('statBestFoot', 'Nothing logged yet');
        setText('statStreakFoot', 'Nothing logged yet');
        return;
    }

    const weekStart = daysAgoKey(6);   // today inclusive = last 7 days
    const prevStart = daysAgoKey(13);
    const inThisWeek = log => log.date >= weekStart;
    const inPrevWeek = log => log.date >= prevStart && log.date < weekStart;

    // Sessions
    const sessions = new Set(logs.map(sessionKeyOf));
    const thisWeekSessions = new Set(logs.filter(inThisWeek).map(sessionKeyOf)).size;
    animateCountUp('statSessions', sessions.size, compactNumber);
    setHTML('statSessionsFoot', thisWeekSessions
        ? `<span class="up"><svg class="icon" aria-hidden="true"><use href="#i-up"/></svg>${thisWeekSessions}</span> in the last 7 days`
        : 'None in the last 7 days');

    // Total reps
    const totalReps = logs.reduce((s, l) => s + repsOf(l), 0);
    const thisWeekReps = logs.filter(inThisWeek).reduce((s, l) => s + repsOf(l), 0);
    const prevWeekReps = logs.filter(inPrevWeek).reduce((s, l) => s + repsOf(l), 0);
    animateCountUp('statReps', totalReps, compactNumber);
    setHTML('statRepsFoot', deltaMarkup(thisWeekReps - prevWeekReps, ' reps', 'previous week'));

    // Best single set
    let best = null;
    logs.forEach(log => {
        (Array.isArray(log.sets) ? log.sets : []).forEach(s => {
            if (typeof s.reps === 'number' && (!best || s.reps > best.reps)) {
                best = { reps: s.reps, exercise: log.exercise, date: log.date };
            }
        });
    });
    if (best) {
        animateCountUp('statBest', best.reps, n => `${n}<span class="unit">reps</span>`);
        setText('statBestFoot', `${best.exercise} · ${formatDate(best.date)}`);
    } else {
        setText('statBest', '—');
        setText('statBestFoot', 'No sets recorded');
    }

    // Streak
    const streak = trainingStreakWeeks(logs);
    if (streak) {
        animateCountUp('statStreak', streak, n => `${n}<span class="unit">${streak === 1 ? 'week' : 'weeks'}</span>`);
    } else {
        setText('statStreak', '0');
    }
    setText('statStreakFoot', streak ? 'Consecutive weeks trained' : 'No recent activity');
}

// ==================== PROGRESSION ====================

function populateExerciseSelect() {
    // Show only exercises planned for the selected session day (not every exercise in logs)
    const sessionDay = parseInt(document.getElementById('sessionDay').value) || 1;
    const schedule = getScheduleData();
    const dayKey = `day${sessionDay}`;
    const exercises = schedule[dayKey] || [];

    const select = document.getElementById('exerciseSelect');
    const currentValue = select.value;

    if (!exercises || exercises.length === 0) {
        select.innerHTML = '<option value="">No exercises for selected day</option>';
        return;
    }

    select.innerHTML = '<option value="">Choose an exercise</option>' +
        exercises.map(ex => `<option value="${esc(ex.name)}">${esc(ex.name)}</option>`).join('');

    // Restore previous selection if it still exists in today's plan
    if (exercises.some(e => e.name === currentValue)) {
        select.value = currentValue;
    }
}

// Logs for the current filter, oldest first (sessions on one date ordered by number)
function logsForSelectedExercise() {
    const selected = document.getElementById('exerciseSelect').value;
    return getLogsData()
        .filter(log => !selected || log.exercise === selected)
        .sort((a, b) => {
            const delta = parseDateKey(a.date) - parseDateKey(b.date);
            if (delta !== 0) return delta;
            return (parseInt(a.sessionNumber) || 1) - (parseInt(b.sessionNumber) || 1);
        });
}

function sessionLabel(log) {
    const num = log.sessionNumber ? `#${log.sessionNumber}` : '#1';
    return log.sessionName ? `${num} · ${log.sessionName}` : num;
}

function destroyCharts() {
    if (repsChart) { repsChart.destroy(); repsChart = null; }
    if (weightChart) { weightChart.destroy(); weightChart = null; }
}

// Shared chart chrome: recessive hairline grid, muted ticks, no legend
// (single series — the caption names it), crosshair-style shared tooltip.
function lineChartOptions(valueLabel, integersOnly) {
    const ink = cssVar('--ink-2', '#1D3A5F');
    const muted = cssVar('--ink-muted', '#53657D');
    const grid = cssVar('--grid', 'rgba(16, 35, 63, 0.08)');
    const line = cssVar('--line', 'rgba(16, 35, 63, 0.12)');

    return {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        layout: { padding: { top: 4, right: 6 } },
        plugins: {
            legend: { display: false },
            tooltip: {
                // Opaque chart-chrome token, not the translucent glass --card —
                // a canvas-drawn tooltip has no backdrop-filter to soften it.
                backgroundColor: cssVar('--card-solid', '#F8FAFC'),
                titleColor: cssVar('--ink', '#10233F'),
                bodyColor: ink,
                borderColor: line,
                borderWidth: 1,
                padding: 10,
                cornerRadius: 8,
                displayColors: false,
                titleFont: { size: 12, weight: '600' },
                bodyFont: { size: 12 },
                callbacks: {
                    label: ctx => ctx.raw == null ? 'Not recorded' : `${valueLabel}: ${ctx.raw}`
                }
            }
        },
        scales: {
            x: {
                grid: { display: false },
                border: { color: line },
                ticks: { color: muted, font: { size: 11 }, maxRotation: 0, autoSkipPadding: 12 }
            },
            y: {
                beginAtZero: true,
                grid: { color: grid, drawTicks: false },
                border: { display: false },
                ticks: {
                    color: muted,
                    font: { size: 11 },
                    padding: 8,
                    maxTicksLimit: 6,        // keep the grid recessive
                    precision: integersOnly ? 0 : undefined
                }
            }
        }
    };
}

function seriesStyle(color) {
    return {
        borderColor: color,
        backgroundColor: withAlpha(color, 0.16),   // area wash, never a saturated block
        borderWidth: 2,
        tension: 0.25,
        fill: true,
        spanGaps: true,
        pointRadius: 4,                            // 8px mark
        pointHoverRadius: 6,
        pointBackgroundColor: color,
        pointBorderColor: cssVar('--card-solid', '#F8FAFC'),
        pointBorderWidth: 2,                       // 2px surface ring
        pointHitRadius: 14                          // generous hit target
    };
}

function updateCharts() {
    const selectedExercise = document.getElementById('exerciseSelect').value;
    const grid = document.querySelector('.charts-grid');
    const empty = document.getElementById('chartEmpty');

    const showEmpty = (message) => {
        destroyCharts();
        if (grid) grid.classList.add('hide');
        if (empty) empty.classList.add('show');
        setText('chartEmptyText', message);
    };

    renderHistoryTable();

    if (!selectedExercise) {
        showEmpty('Select an exercise to see its progression.');
        return;
    }

    const exerciseLogs = logsForSelectedExercise();
    if (exerciseLogs.length === 0) {
        showEmpty(`No sessions logged for ${selectedExercise} yet.`);
        return;
    }

    if (grid) grid.classList.remove('hide');
    if (empty) empty.classList.remove('show');

    const labels = exerciseLogs.map(log => {
        const num = log.sessionNumber && log.sessionNumber > 1 ? ` #${log.sessionNumber}` : '';
        return `${formatDate(log.date)}${num}`;
    });
    const dropData = exerciseLogs.map(dropRepsOf);
    const mainData = exerciseLogs.map((log, i) => repsOf(log) - dropData[i]);
    const hasDrops = dropData.some(n => n > 0);
    const weightData = exerciseLogs.map(log => kgToDisplay(log.weight));

    destroyCharts();

    // Stacked bars: working-weight reps, with drop-set reps on top in a lighter shade.
    const mainColor = cssVar('--series-1', '#142B4A');
    const dropColor = cssVar('--series-2', '#4A7FB5');
    const repsOptions = lineChartOptions('Reps', true);
    repsOptions.scales.x.stacked = true;
    repsOptions.scales.y.stacked = true;
    repsOptions.plugins.legend = { display: hasDrops, position: 'bottom', labels: { boxWidth: 10, boxHeight: 10, color: cssVar('--ink-muted', '#53657D'), font: { size: 11 } } };
    repsOptions.plugins.tooltip.displayColors = hasDrops;
    repsOptions.plugins.tooltip.callbacks = {
        label: ctx => `${ctx.dataset.label}: ${ctx.raw}`,
        footer: items => hasDrops ? `Total: ${items.reduce((s, it) => s + (it.raw || 0), 0)} reps` : ''
    };
    const bar = color => ({ backgroundColor: color, borderRadius: 4, borderSkipped: false, maxBarThickness: 28, categoryPercentage: 0.7 });
    const repsDatasets = [Object.assign({ label: hasDrops ? 'Working weight' : 'Total reps', data: mainData }, bar(mainColor))];
    if (hasDrops) repsDatasets.push(Object.assign({ label: 'Drop set', data: dropData }, bar(withAlpha(dropColor, 0.75))));

    repsChart = new Chart(document.getElementById('repsChart').getContext('2d'), {
        type: 'bar',
        data: { labels: labels, datasets: repsDatasets },
        options: repsOptions
    });

    weightChart = new Chart(document.getElementById('weightChart').getContext('2d'), {
        type: 'line',
        data: {
            labels: labels,
            datasets: [Object.assign({ label: `Weight (${weightUnit()})`, data: weightData }, seriesStyle(cssVar('--series-2', '#4A7FB5')))]
        },
        options: lineChartOptions(`Weight (${weightUnit()})`, false)
    });
}

// The table twin: every plotted value is also readable as text.
function renderHistoryTable() {
    const body = document.getElementById('historyBody');
    if (!body) return;

    const rows = logsForSelectedExercise().slice().reverse(); // newest first

    if (rows.length === 0) {
        body.innerHTML = `<tr><td colspan="7" class="empty-cell">No sessions logged yet.</td></tr>`;
        return;
    }

    body.innerHTML = rows.map(log => {
        const sets = (Array.isArray(log.sets) ? log.sets : []).map(formatSetWithWeight).join(' / ') || '—';
        const weight = typeof log.weight === 'number' ? fmtWeightUnit(log.weight) : '—';
        // The id rides in a data attribute rather than the handler string so a
        // key can never break the markup, same reason the exercise cards do it.
        return `
            <tr>
                <td>${esc(formatDate(log.date))}</td>
                <td>${esc(log.exercise)}</td>
                <td>${esc(sessionLabel(log))}</td>
                <td>${esc(sets)}</td>
                <td class="num">${repsOf(log)}</td>
                <td class="num">${esc(weight)}</td>
                <td class="col-action">
                    <button type="button" class="icon-btn" data-log-id="${esc(log.id)}"
                            aria-label="Delete ${esc(log.exercise)} on ${esc(formatDate(log.date))}"
                            onclick="deleteLogById(this.dataset.logId)">
                        <svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg>
                    </button>
                </td>
            </tr>`;
    }).join('');
}

// ==================== PWA ====================

// Relative path on purpose: GitHub Pages serves this from /<repo>/, so an
// absolute '/sw.js' would 404 and the scope would be wrong.
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js').catch(err => {
            console.warn('Service worker registration failed:', err);
        });
    });
}
