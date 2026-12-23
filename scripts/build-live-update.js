// Builds the live-update bundle that installed Android apps download quietly
// (via @capgo/capacitor-updater), so a change to the screens reaches phones
// without reinstalling the APK.
//
// Output, published with the website by .github/workflows/static.yml:
//   live/manifest.json          { version, native, url, checksum, size }
//   live/bundle-<version>.zip   the contents of www/
//
// `native` is the Android versionCode this web code was built against. The
// app only applies a bundle whose `native` equals its own versionCode, so new
// screens never land on an older shell that lacks a plugin they call. Bump
// versionCode only for native changes (plugins, permissions, Android files);
// web-only changes keep it and go out as live updates.

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WWW = path.join(ROOT, 'www');
const LIVE = path.join(ROOT, 'live');

execFileSync(process.execPath, [path.join(__dirname, 'build-www.js')], { stdio: 'inherit' });

const { version } = JSON.parse(fs.readFileSync(path.join(WWW, 'web-version.json'), 'utf8'));
const gradle = fs.readFileSync(path.join(ROOT, 'android', 'app', 'build.gradle'), 'utf8');
const nativeMatch = gradle.match(/^\s*versionCode\s+(\d+)/m);
if (!nativeMatch) throw new Error('versionCode not found in android/app/build.gradle');
const native = parseInt(nativeMatch[1], 10);

fs.rmSync(LIVE, { recursive: true, force: true });
fs.mkdirSync(LIVE, { recursive: true });

const zipName = `bundle-${version}.zip`;
// -X drops extra file attributes; index.html ends up at the zip root, as the plugin requires.
execFileSync('zip', ['-q', '-r', '-X', path.join(LIVE, zipName), '.'], { cwd: WWW, stdio: 'inherit' });

const zipBytes = fs.readFileSync(path.join(LIVE, zipName));
const manifest = {
    version,
    native,
    url: zipName,   // relative to manifest.json
    checksum: crypto.createHash('sha256').update(zipBytes).digest('hex'),
    size: zipBytes.length,
    builtAt: new Date().toISOString()
};
fs.writeFileSync(path.join(LIVE, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`Live update ${version} for native ${native}: ${(zipBytes.length / 1024).toFixed(0)} KB`);
