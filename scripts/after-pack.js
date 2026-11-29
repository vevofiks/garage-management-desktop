const fs = require('fs');
const path = require('path');
const { copyMissingNextRequires, directorySize, ensureSqliteRuntime, pruneStandalone } = require('./standalone-pack');

const copyOptions = { recursive: true, dereference: true };

exports.default = async function (context) {
  console.log('[afterPack] Checking standalone node_modules in packaged app...');
  const projectDir = context.packager.projectDir;
  const standaloneNodeModules = path.join(projectDir, '.next/standalone/node_modules');
  const standaloneDir = path.join(context.appOutDir, 'resources/standalone');
  const targetNodeModules = path.join(standaloneDir, 'node_modules');

  if (fs.existsSync(standaloneNodeModules)) {
    console.log('[afterPack] Copying standalone node_modules to resources/standalone/node_modules...');
    if (fs.existsSync(targetNodeModules)) {
      fs.rmSync(targetNodeModules, { recursive: true, force: true });
    }
    fs.cpSync(standaloneNodeModules, targetNodeModules, copyOptions);
    console.log('[afterPack] Successfully copied standalone node_modules.');
  } else {
    console.warn('[afterPack] Warning: .next/standalone/node_modules not found in project directory.');
  }

  // electron-builder drops the standalone root node_modules during extraResources
  // copy. The block above puts the traced modules back. Do not replace `next`
  // with the full package from the project — that is the compiler and source maps.
  copyMissingNextRequires(standaloneDir, path.join(projectDir, 'node_modules'));
  ensureSqliteRuntime(standaloneDir, path.join(projectDir, 'node_modules'));

  const pgPackages = [
    'pg',
    'pg-pool',
    'pg-protocol',
    'pg-types',
    'pgpass',
    'pg-cloudflare',
    'pg-connection-string',
    'pg-int8',
    'postgres-array',
    'postgres-bytea',
    'postgres-date',
    'postgres-interval',
  ];
  for (const pkg of pgPackages) {
    const src = path.join(projectDir, 'node_modules', pkg);
    const dest = path.join(targetNodeModules, pkg);
    if (fs.existsSync(src)) {
      console.log(`[afterPack] Ensuring ${pkg} in resources/standalone/node_modules/${pkg}...`);
      fs.cpSync(src, dest, copyOptions);
    }
  }

  pruneStandalone(standaloneDir);
  const payloadMb = (directorySize(standaloneDir) / 1024 / 1024).toFixed(1);
  console.log(`[afterPack] Standalone payload in the package: ${payloadMb} MB`);
  console.log('[afterPack] afterPack hook completed successfully.');
};
