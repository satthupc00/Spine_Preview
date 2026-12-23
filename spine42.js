// ---------------------------------------------------------------------------
// Spine 4.2 and 4.3 runtimes (official @esotericsoftware/spine-pixi-v7), used next to pixi-spine,
// which only goes up to 4.1. A Spine runtime only reads json of its own major.minor, so both
// versions are installed side by side (4.3 under the npm alias "spine-pixi-v7-43"). The package is
// ESM-only, so its self-contained IIFE build is evaluated here with this module's require (it
// pulls @pixi/* from the same copies pixi.js uses).
//
// A runtime registers its own PIXI.Assets loaders for .atlas / .json on load; those would
// compete with pixi-spine's loaders for 3.x files, so they are taken out again — 4.2+ files are
// loaded by hand in SpineStage.loadSkeletonData. Its renderer plugin (dark tint) stays, and must be
// registered before the PIXI renderer is created, hence no lazy loading.
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const PIXI = require('pixi.js');

function loadRuntime(packageDir, patch = src => src) {
  const file = path.join(__dirname, 'node_modules', packageDir, 'dist', 'iife', 'spine-pixi-v7.js');
  const added = [];
  const realAdd = PIXI.extensions.add;
  PIXI.extensions.add = function (...exts) { added.push(...exts); return realAdd.apply(this, exts); };
  let runtime;
  try {
    runtime = new Function('require', patch(fs.readFileSync(file, 'utf-8')) + '\nreturn spine;')(require);
  } finally {
    PIXI.extensions.add = realAdd;
  }
  added.filter(e => e && e.extension === PIXI.ExtensionType.Asset).forEach(e => PIXI.extensions.remove(e));
  return runtime;
}

const S42 = loadRuntime('@esotericsoftware/spine-pixi-v7');
// Both runtimes call their dark tint renderer plugin "darkTintBatch"; give 4.3 its own name.
const S43 = loadRuntime('spine-pixi-v7-43', src => src.replace(/darkTintBatch/g, 'darkTintBatch43'));

module.exports = { S42, S43 };
