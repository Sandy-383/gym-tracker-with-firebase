// Populates www/ (Capacitor's webDir) as a copy of the static site's source
// files. There's no bundler here on purpose — this project has no build step
// for the web app itself; www/ just needs to exist as a separate folder so
// Capacitor can sync it into android/ without also copying android/ into
// itself. The GitHub Pages deploy (.github/workflows/static.yml) still
// publishes the repo root directly and is untouched by this script.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WWW = path.join(ROOT, 'www');

const FILES = [
    'index.html',
    'styles.css',
    'script.js',
    'firebase-config.js',
    'manifest.webmanifest',
    'sw.js',
];

const DIRS = ['icons', 'assets', 'vendor'];

function copyFile(rel) {
    const src = path.join(ROOT, rel);
    const dest = path.join(WWW, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
}

function copyDir(rel) {
    const src = path.join(ROOT, rel);
    const dest = path.join(WWW, rel);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(src, dest, { recursive: true });
}

fs.rmSync(WWW, { recursive: true, force: true });
fs.mkdirSync(WWW, { recursive: true });

for (const file of FILES) copyFile(file);
for (const dir of DIRS) copyDir(dir);

// Stamp the web content with a hash of its files. The app reads this to know
// which live-update bundle it is running (see build-live-update.js): same
// files, same version, so a commit that changes no web file never makes phones
// download anything.
const crypto = require('crypto');
function listFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const p = path.join(dir, e.name);
        return e.isDirectory() ? listFiles(p) : [p];
    });
}
const hash = crypto.createHash('sha256');
listFiles(WWW).map(p => path.relative(WWW, p).split(path.sep).join('/')).sort().forEach(rel => {
    hash.update(rel + '\0');
    hash.update(fs.readFileSync(path.join(WWW, rel)));
});
const version = hash.digest('hex').slice(0, 12);
fs.writeFileSync(path.join(WWW, 'web-version.json'), JSON.stringify({ version }) + '\n');

console.log(`Copied ${FILES.length} files and ${DIRS.length} folders into www/ (web version ${version})`);
