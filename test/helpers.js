import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

export const CLI = fileURLToPath(new URL('../indexer/cli.js', import.meta.url));

export const git = (root, ...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

export function write(root, files) {
    for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
    }
}

/** 임시 git 레포를 만들고 테스트가 끝나면 지웁니다. */
export function tempRepo(t, files) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'code-index-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
    git(root, 'init', '-q');
    write(root, files);
    git(root, 'add', '-A');
    return root;
}

export const build = (root) => {
    const r = spawnSync(process.execPath, [CLI, 'build', root, '--facts-only'], { encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
};
