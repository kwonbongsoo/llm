import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { checkFreshness } from '../indexer/freshness.js';
import { installHooks, removeHooks } from '../indexer/hooks.js';
import { listRepos } from '../indexer/registry.js';
import { searchIndex, getOverview } from '../mcp/code-index.js';
import { refreshDecision } from '../services/indexRefresh.js';
import * as store from '../indexer/store.js';
import { build, git, tempRepo, write } from './helpers.js';

const NONE = { changed: [], added: [], removed: [] };
const quiet = () => {};

test('인덱싱 직후에는 경고가 없고, 바뀐·새·없어진 파일을 찾음', (t) => {
    const root = tempRepo(t, { 'a.js': 'function alpha() {}\n', 'b.js': '', 'img.bin': '\0\0' });
    build(root);
    assert.deepEqual(checkFreshness(root), NONE);
    assert.ok(!searchIndex(root, 'alpha').text.includes('⚠'));

    write(root, { 'a.js': 'function alpha2() {}\n', 'c.js': '' });
    fs.rmSync(path.join(root, 'b.js'));
    git(root, 'add', 'c.js');
    assert.deepEqual(checkFreshness(root), { changed: ['a.js'], added: ['c.js'], removed: ['b.js'] });
    const text = searchIndex(root, 'alpha').text;
    assert.match(text, /a\.js \(⚠ 인덱싱 뒤 바뀜\)/);
    assert.match(text, /바뀐 파일 1개, 새 파일 1개, 없어진 파일 1개/);
    assert.match(getOverview(root), /바뀐 파일 1개/);

    build(root);
    assert.deepEqual(checkFreshness(root), NONE);
});

test('저장만 다시 하고 내용이 같으면 바뀐 것으로 보지 않음', (t) => {
    const root = tempRepo(t, { 'a.js': 'x' });
    build(root);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(root, 'a.js'), later, later);
    assert.deepEqual(checkFreshness(root), NONE);
});

test('인덱싱 중이면 건너뛰고, 죽은 프로세스의 잠금은 무시', (t) => {
    const root = tempRepo(t, { 'a.js': '' });
    const release = store.acquireBuildLock(root);
    assert.match(build(root), /이미 다른 인덱싱이 진행 중/);
    release();
    fs.writeFileSync(path.join(root, '.index', 'build.lock'), '999999999');
    assert.match(build(root), /대상 파일 1개/);
    assert.equal(store.isLocked(root), false);
});

test('훅: 기존 훅을 보존하고, 커밋하면 facts가 갱신되고, remove로 원래대로', async (t) => {
    const root = tempRepo(t, { 'a.js': 'function before() {}\n', '.gitignore': '.index/\n' });
    process.env.INDEX_REPOS_FILE = path.join(root, '.index', 'repos.json');
    t.after(() => { delete process.env.INDEX_REPOS_FILE; });
    const existing = '#!/bin/sh\necho mine\nexit 0\n';
    const hook = path.join(root, '.git', 'hooks', 'post-commit');
    write(root, { '.git/hooks/post-commit': existing });
    git(root, 'commit', '-qm', 'init');
    build(root);

    installHooks(root, quiet);
    installHooks(root, quiet); // 두 번 등록해도 한 번만 들어감
    assert.equal(fs.readFileSync(hook, 'utf-8').split('>>> code-index').length, 2);
    assert.equal(listRepos().length, 1);

    write(root, { 'a.js': 'function after() {}\n' });
    git(root, 'commit', '-qm', 'change', 'a.js'); // 경로를 준 커밋은 임시 인덱스 파일을 씀
    const symbols = () => store.readFileRecord(root, 'a.js').facts.symbols.map(s => s.name);
    for (let i = 0; i < 100 && (symbols()[0] !== 'after' || store.isLocked(root)); i++) await sleep(100);
    assert.deepEqual(symbols(), ['after']);
    assert.deepEqual(checkFreshness(root), NONE);

    removeHooks(root, quiet);
    assert.equal(fs.readFileSync(hook, 'utf-8'), existing);
    assert.equal(fs.existsSync(path.join(root, '.git', 'hooks', 'post-merge')), false);
    assert.deepEqual(listRepos(), []);
});

test('core.hooksPath를 쓰는 레포는 고치지 않고 안내', (t) => {
    const root = tempRepo(t, { 'a.js': '' });
    git(root, 'config', 'core.hooksPath', '.husky');
    assert.throws(() => installHooks(root, quiet), /core\.hooksPath/);
});

test('자동 요약: 밀린 것이 적을 때만', () => {
    assert.equal(refreshDecision({ pending_summary_count: 3 }, 100), 'run');
    assert.equal(refreshDecision({ pending_summary_count: 0, pending_dir_count: 1 }, 100), 'run');
    assert.equal(refreshDecision({ pending_summary_count: 500 }, 100), 'too-many');
    assert.equal(refreshDecision({ pending_summary_count: 0 }, 100), 'none');
});
