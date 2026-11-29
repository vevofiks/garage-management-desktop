const fs = require('fs');
const path = require('path');

const copyOptions = { recursive: true, dereference: true };

function hasNativeBinding(pkgDir) {
  const release = path.join(pkgDir, 'build', 'Release');
  if (!fs.existsSync(release)) return false;
  return fs.readdirSync(release).some((name) => name.endsWith('.node'));
}

function copySqliteRuntime(srcPkg, destPkg) {
  fs.mkdirSync(destPkg, { recursive: true });
  const packageJson = path.join(srcPkg, 'package.json');
  if (fs.existsSync(packageJson)) {
    fs.copyFileSync(packageJson, path.join(destPkg, 'package.json'));
  }
  const lib = path.join(srcPkg, 'lib');
  if (fs.existsSync(lib)) {
    fs.cpSync(lib, path.join(destPkg, 'lib'), copyOptions);
  }
  const release = path.join(srcPkg, 'build', 'Release');
  if (!fs.existsSync(release)) return;
  const destRelease = path.join(destPkg, 'build', 'Release');
  fs.mkdirSync(destRelease, { recursive: true });
  for (const name of fs.readdirSync(release)) {
    if (name.endsWith('.node')) {
      fs.copyFileSync(path.join(release, name), path.join(destRelease, name));
    }
  }
}

// The prebuilt .node is what the server loads. deps/ and src/ are the SQLite
// sources used only to compile that binding, and they are most of the package.
function ensureSqliteRuntime(standaloneDir, projectNodeModules) {
  const dest = path.join(standaloneDir, 'node_modules', 'better-sqlite3');
  const src = path.join(projectNodeModules, 'better-sqlite3');
  if (!hasNativeBinding(dest) && fs.existsSync(src)) {
    console.log('Copying better-sqlite3 runtime (prebuilt binding only)...');
    copySqliteRuntime(src, dest);
  } else {
    console.log('better-sqlite3 prebuilt binding already present.');
  }
  for (const junk of ['deps', 'src']) {
    const junkPath = path.join(dest, junk);
    if (fs.existsSync(junkPath)) fs.rmSync(junkPath, { recursive: true, force: true });
  }
  if (!hasNativeBinding(dest)) {
    console.error('ERROR: better-sqlite3 native binding missing from the standalone build.');
    process.exit(1);
  }
}

// Next's standalone trace already contains the server runtime (about 14 MB).
// Copying node_modules/next wholesale pulls in the compiler, docs, and source
// maps (about 176 MB) and is what made the installer so large.
function assertTracedNext(standaloneDir) {
  const required = [
    'node_modules/next/package.json',
    'node_modules/next/dist/server/next.js',
    'node_modules/next/dist/server/lib/start-server.js',
  ];
  const missing = required.filter((rel) => !fs.existsSync(path.join(standaloneDir, rel)));
  if (missing.length > 0) {
    console.error('ERROR: Next.js standalone trace is missing runtime files:');
    missing.forEach((rel) => console.error('  ' + rel));
    process.exit(1);
  }
  console.log('Using traced Next.js runtime (the full next package is not packaged).');
}

function pruneStandalone(standaloneDir) {
  const walk = (dir, parentName) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (parentName === 'better-sqlite3' && (entry.name === 'deps' || entry.name === 'src')) {
          fs.rmSync(entryPath, { recursive: true, force: true });
          continue;
        }
        walk(entryPath, entry.name);
        continue;
      }
      if (entry.name.endsWith('.map')) fs.rmSync(entryPath);
    }
  };
  walk(standaloneDir, '');
}

function directorySize(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) total += directorySize(entryPath);
    else total += fs.statSync(entryPath).size;
  }
  return total;
}

module.exports = {
  assertTracedNext,
  directorySize,
  ensureSqliteRuntime,
  pruneStandalone,
};
