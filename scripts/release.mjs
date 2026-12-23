#!/usr/bin/env node
/**
 * Script de publicação em nuvem do Guardião WhatsApp:
 * Faz push do branch atual e da tag v<version> para que o GitHub Actions
 * (.github/workflows/release.yml) construa o instalador Windows x64 e publique
 * o release (NSIS + .blockmap + latest.yml) automaticamente no GitHub Releases.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version;
const tag = `v${version}`;

function runGit(args, inherit = true) {
  return execFileSync('git', args, {
    cwd: rootDir,
    stdio: inherit ? 'inherit' : 'pipe',
    encoding: 'utf8'
  });
}

const status = runGit(['status', '--porcelain'], false).trim();
if (status) {
  console.error('❌ Existem alterações não commitadas no repositório. Faça commit antes de publicar:\n');
  console.error(status);
  process.exit(1);
}

console.log(`\n🚀 Enviando código e disparando release ${tag} no GitHub Actions...`);
runGit(['push', 'origin', 'HEAD']);

const existingTag = runGit(['tag', '-l', tag], false).trim();
if (!existingTag) {
  runGit(['tag', '-a', tag, '-m', `Release ${tag}`]);
}

runGit(['push', 'origin', tag]);

console.log(`\n✅ Tag ${tag} enviada com sucesso!`);
console.log('☁️  O GitHub Actions está compilando e publicando o instalador Windows x64:');
console.log('   https://github.com/jonnysundae/whatsapp-guard-mcp/actions\n');
