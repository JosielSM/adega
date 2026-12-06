import { copyFile, lstat, mkdir, readdir } from 'node:fs/promises';
import { posix } from 'node:path';

const publicFiles = [
  '_headers',
  'index.html', 'styles.css', 'auth.css', 'app.js', 'cash-ui.js', 'auth.js', 'visual.js',
  'manifest.webmanifest', 'sw.js', 'offline.html', 'pwa.js', 'navigation.js',
  'profile.js', 'sync.js', 'catalog.html', 'catalog.css', 'catalog.js',
  'catalog-settings.js', 'cart.js', 'no-zoom.js', 'controls.js', 'controls.css',
  'product-form.js', 'money-inputs.js', 'product-images.js',
  'assets/adega-bar.png', 'assets/logo.svg',
  ...[192,512].map(size => `assets/icon-${size}.png`),
  ...[180,192,512].map(size => `assets/icon-prestigio-${size}.png`),
];

const allowed = new Set(publicFiles);
const publicDirectories = new Set(publicFiles.map(file => posix.dirname(file)));

async function verifyOutput(path = '') {
  const directory = path ? `dist/${path}` : 'dist';
  if (!(await lstat(directory)).isDirectory()) {
    throw new Error(`Saída de build inválida em ${directory}.`);
  }
  for (const entry of await readdir(directory, {withFileTypes:true})) {
    const relative = posix.join(path,entry.name);
    if (entry.isDirectory() && publicDirectories.has(relative)) {
      await verifyOutput(relative);
    } else if (!entry.isFile() || !allowed.has(relative)) {
      throw new Error(`Arquivo ou diretório fora da lista pública em dist/${relative}. Retire-o antes de publicar.`);
    }
  }
}

await mkdir('dist',{recursive:true});
await verifyOutput();
for (const directory of publicDirectories) {
  if (directory !== '.') await mkdir(`dist/${directory}`,{recursive:true});
}
for (const file of publicFiles) {
  await copyFile(file,`dist/${file}`);
}
await verifyOutput();
