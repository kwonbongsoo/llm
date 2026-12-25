// 인덱싱한 레포에 git 훅을 등록합니다. 커밋, 병합, 체크아웃, 리베이스 뒤에
// `indexer build --facts-only`를 백그라운드로 돌려 선언과 줄 번호를 최신으로 유지합니다.
// 모델을 쓰지 않으므로 모델 서버가 꺼져 있어도 됩니다. 요약은 위키 서버가 나중에 만듭니다 (services/indexRefresh.js).
//
// 이미 있는 훅은 건드리지 않고 표시한 구간만 덧붙이며, remove는 그 구간만 지웁니다.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { registerRepo, unregisterRepo } from './registry.js';

const HOOKS = ['post-commit', 'post-merge', 'post-checkout', 'post-rewrite'];
const BEGIN = '# >>> code-index (indexer hook install)';
const END = '# <<< code-index';
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.js');

const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const shQuote = (s) => `'${s.split(path.sep).join('/').replace(/'/g, `'\\''`)}'`;

function hookBlock(root) {
    // git이 훅에 넘기는 GIT_INDEX_FILE 등은 임시 파일을 가리킬 수 있어 지웁니다.
    // 출력을 끊고 백그라운드로 돌려 git 명령이 기다리지 않게 합니다.
    return [BEGIN, `(unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE; node ${shQuote(CLI)} build ${shQuote(root)} --facts-only >/dev/null 2>&1 &)`, END].join('\n');
}

function withoutBlock(text) {
    const start = text.indexOf(BEGIN);
    const end = text.indexOf(END, start);
    if (start < 0 || end < 0) return text;
    return text.slice(0, start) + text.slice(end + END.length).replace(/^\r?\n/, '');
}

function locate(repoArg) {
    let root;
    try { root = path.resolve(git(path.resolve(repoArg), 'rev-parse', '--show-toplevel')); } catch {
        throw new Error(`git 저장소가 아니거나 git을 실행할 수 없습니다: ${path.resolve(repoArg)}`);
    }
    return { root, dir: path.resolve(root, git(root, 'rev-parse', '--git-path', 'hooks')) };
}

export function installHooks(repoArg, log = console.log) {
    const { root, dir } = locate(repoArg);
    let custom = '';
    try { custom = git(root, 'config', 'core.hooksPath'); } catch { /* 설정 없음 */ }
    if (custom) {
        // husky처럼 훅 폴더를 따로 관리하는 레포. 커밋되는 파일일 수 있어 직접 고치지 않습니다.
        throw new Error(`이 레포는 core.hooksPath(${custom})를 씁니다. 아래를 ${HOOKS.join(', ')} 훅에 직접 넣으세요.\n${hookBlock(root)}`);
    }

    // 셸 스크립트가 아닌 훅이 하나라도 있으면 아무것도 바꾸기 전에 멈춥니다.
    const current = new Map(HOOKS.map(name => {
        const file = path.join(dir, name);
        return [file, fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : ''];
    }));
    for (const [file, text] of current) {
        if (text && !/^#!.*\b(sh|bash|dash|zsh)\b/.test(text)) throw new Error(`셸 스크립트가 아닌 훅이 이미 있습니다: ${file}`);
    }

    fs.mkdirSync(dir, { recursive: true });
    for (const [file, text] of current) {
        const base = withoutBlock(text) || '#!/bin/sh\n';
        // 기존 훅이 중간에 exit 하더라도 실행되도록 첫 줄(#!) 바로 아래에 넣습니다.
        const eol = base.indexOf('\n');
        const [first, rest] = eol < 0 ? [base, ''] : [base.slice(0, eol), base.slice(eol + 1)];
        fs.writeFileSync(file, `${first}\n${hookBlock(root)}\n${rest}`, { mode: 0o755 });
    }
    registerRepo(root);
    log(`git 훅 등록: ${HOOKS.join(', ')} (${dir})`);
}

export function removeHooks(repoArg, log = console.log) {
    const { root, dir } = locate(repoArg);
    let removed = 0;
    for (const name of HOOKS) {
        const file = path.join(dir, name);
        if (!fs.existsSync(file)) continue;
        const text = fs.readFileSync(file, 'utf-8');
        const rest = withoutBlock(text);
        if (rest === text) continue;
        if (/^#!.*\s*$/.test(rest.trim()) || !rest.trim()) fs.rmSync(file); // 우리가 만든 훅
        else fs.writeFileSync(file, rest);
        removed++;
    }
    unregisterRepo(root);
    log(`git 훅 제거: ${removed}개`);
}
