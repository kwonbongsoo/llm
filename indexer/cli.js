#!/usr/bin/env node
// 코드 인덱서 CLI
//   indexer build [repo] [--facts-only]
//     레포를 인덱싱합니다. 바뀐 파일만 다시 처리하므로, 처음 실행이 곧 전체 인덱싱이고
//     중간에 끊겨도 다시 실행하면 이어서 진행합니다.
//     --facts-only : 모델 없이 코드에서 뽑는 정보(facts)만 갱신합니다.
//   indexer hook install|remove [repo]
//     커밋, 병합, 체크아웃 뒤에 facts를 자동으로 갱신하는 git 훅을 넣거나 뺍니다 (hooks.js).
//   indexer eval [질문 파일] [-v] [--save]
//     정답을 아는 질문으로 검색 순위를 평가합니다 (eval.js).
//   indexer measure ...
//     Claude Code 세션 기록에서 토큰 사용량과 도구 사용을 합산합니다 (measure.js).
//
// 순서: 파일 수집 → facts 추출 → 파일 요약 → 디렉터리 요약 → 개요 → search.json, meta.json
import path from 'path';
import { collectFiles, listTrackedFiles } from './collect.js';
import { extractFacts, buildResolveContext } from './extract.js';
import { checkModelServer, summarizeFile, summarizeDir, writeOverviewText, ModelUnavailableError } from './summarize.js';
import { resolveTranscript, listSessions, analyzeSession, formatReport } from './measure.js';
import { installHooks, removeHooks } from './hooks.js';
import { runEval } from './eval.js';
import * as store from './store.js';
import { LLM_MODEL, INDEX_PROMPT_VERSION } from '../config/env.js';

const USAGE = `사용법:
  indexer build [repo] [--facts-only]   레포를 인덱싱합니다 (기본: 현재 폴더)
    --facts-only   모델 없이 코드에서 뽑는 정보만 갱신
  indexer hook install [repo]           커밋·병합·체크아웃 뒤 facts를 자동 갱신하는 git 훅 등록
  indexer hook remove [repo]            등록한 훅 제거
  indexer eval [질문 파일] [-v] [--save]
                                        정답을 아는 질문으로 검색 순위 평가 (기본: eval/search-cases.json)
    -v         1위로 찾은 질문도 표시
    --save     이번 결과를 비교 기준으로 저장
  indexer measure --list [repo]         이 레포에서 연 Claude Code 세션 목록 (최근 순)
  indexer measure <세션> [세션2] [--files]
                                        세션의 토큰 사용량과 도구 사용을 합산합니다.
                                        두 개를 주면 나란히 비교합니다 (인덱스 없이 A, 있이 B).
    <세션>      세션 ID, ID 앞부분(8자 이상), 또는 기록 파일(.jsonl) 경로
    --files    읽은 파일 목록도 표시`;

const ETA_FIRST = 50;   // 이 개수를 처리한 뒤 첫 예상 시간 출력
const ETA_EVERY = 100;  // 이후 이 개수마다 다시 출력
const MAP_DEPTH = 2;    // 개요의 폴더 지도에 넣을 깊이
const EXTRA_MAX_CHARS = 4000;

const log = (msg) => console.log(`[인덱서] ${msg}`);
const now = () => new Date().toISOString();
const formatDuration = (ms) => {
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}초` : s < 3600 ? `${Math.floor(s / 60)}분 ${s % 60}초` : `${Math.floor(s / 3600)}시간 ${Math.floor((s % 3600) / 60)}분`;
};
const needsSummary = (record) => record.summary_hash !== record.hash || record.prompt_version !== INDEX_PROMPT_VERSION;

// ── 1. 수집과 facts ──────────────────────────────────────

function updateFacts(root, files) {
    const fileSet = new Set(files.map(f => f.path));
    const context = buildResolveContext(files); // tsconfig/jsconfig의 paths 별칭
    const counts = { added: 0, changed: 0, unchanged: 0, removed: 0 };
    const records = new Map();

    for (const file of files) {
        const previous = store.readFileRecord(root, file.path);
        // facts는 항상 다시 뽑습니다(비용이 거의 없고, 추출 규칙이 바뀌어도 바로 반영되도록).
        // summary는 이전 것을 유지하고, summary_hash로 최신 여부를 판단합니다.
        const record = {
            path: file.path,
            hash: file.hash,
            facts: extractFacts(file.path, file.text, fileSet, context),
            summary: previous?.summary ?? null,
            summary_hash: previous?.summary_hash ?? null,
            prompt_version: previous?.prompt_version ?? null,
            model: previous?.model ?? null,
            generated_at: previous?.generated_at ?? null,
        };

        if (!previous) counts.added++;
        else if (previous.hash !== file.hash) counts.changed++;
        else counts.unchanged++;

        if (JSON.stringify(previous) !== JSON.stringify(record)) store.writeFileRecord(root, record);
        records.set(file.path, record);
    }

    // 더 이상 대상이 아닌 파일(삭제, 제외 규칙 추가)의 기록을 지웁니다.
    for (const rel of store.listFileRecordPaths(root)) {
        if (!fileSet.has(rel)) { store.removeFileRecord(root, rel); counts.removed++; }
    }
    return { records, counts };
}

// ── 2. 파일 요약 ─────────────────────────────────────────

async function summarizeFiles(root, files, records) {
    const textByPath = new Map(files.map(f => [f.path, f.text]));
    const targets = [...records.values()].filter(needsSummary);
    const result = { done: 0, failed: 0, interrupted: false };
    if (targets.length === 0) return result;

    log(`파일 요약 ${targets.length}개 시작`);
    const startedAt = Date.now();
    const width = String(targets.length).length;

    for (const [i, record] of targets.entries()) {
        const t = Date.now();
        try {
            const summary = await summarizeFile(record.path, textByPath.get(record.path), record.facts);
            Object.assign(record, {
                summary,
                summary_hash: record.hash,
                prompt_version: INDEX_PROMPT_VERSION,
                model: LLM_MODEL,
                generated_at: now(),
            });
            store.writeFileRecord(root, record); // 하나 끝날 때마다 저장 (중간에 끊겨도 이어서 진행)
            result.done++;
            console.log(`  [${String(i + 1).padStart(width)}/${targets.length}] ${record.path} (${((Date.now() - t) / 1000).toFixed(1)}초)`);
        } catch (err) {
            if (err instanceof ModelUnavailableError) {
                log(`모델 서버 연결이 끊겨 멈춥니다. 다음 실행 때 남은 ${targets.length - i}개부터 이어서 진행합니다.`);
                result.interrupted = true;
                break;
            }
            result.failed++;
            console.log(`  [${String(i + 1).padStart(width)}/${targets.length}] ${record.path} 실패: ${err.message}`);
        }

        const processed = i + 1;
        if (processed < targets.length && (processed === ETA_FIRST || (processed > ETA_FIRST && (processed - ETA_FIRST) % ETA_EVERY === 0))) {
            const avg = (Date.now() - startedAt) / processed;
            log(`평균 ${(avg / 1000).toFixed(1)}초/파일, 남은 ${targets.length - processed}개 예상 ${formatDuration(avg * (targets.length - processed))}`);
        }
    }
    log(`파일 요약 완료 ${result.done}개${result.failed ? `, 실패 ${result.failed}개 (다음 실행 때 다시 시도)` : ''}, 걸린 시간 ${formatDuration(Date.now() - startedAt)}`);
    return result;
}

// ── 3. 디렉터리 요약 ─────────────────────────────────────

/** 파일 목록에서 폴더별 직속 항목을 만듭니다. 루트('.')도 포함합니다. */
function buildTree(paths) {
    const tree = new Map([['.', { files: [], dirs: new Set() }]]);
    const ensure = (dir) => { if (!tree.has(dir)) tree.set(dir, { files: [], dirs: new Set() }); return tree.get(dir); };
    for (const rel of paths) {
        let dir = path.posix.dirname(rel);
        ensure(dir).files.push(path.posix.basename(rel));
        while (dir !== '.') {
            const parent = path.posix.dirname(dir);
            ensure(parent).dirs.add(path.posix.basename(dir));
            dir = parent;
        }
    }
    return tree;
}

const childPath = (dir, name) => (dir === '.' ? name : `${dir}/${name}`);

function childrenOf(root, dir, node, records) {
    return [
        ...[...node.dirs].sort().map(name => {
            const rec = store.readDirRecord(root, childPath(dir, name));
            return { name, type: 'dir', role: rec?.role ?? null, keywords: rec?.keywords ?? [] };
        }),
        ...node.files.sort().map(name => {
            const summary = records.get(childPath(dir, name))?.summary;
            return { name, type: 'file', role: summary?.role ?? null, keywords: summary?.keywords ?? [] };
        }),
    ];
}

async function summarizeDirs(root, records, canUseModel) {
    const tree = buildTree([...records.keys()]);
    const dirs = [...tree.keys()].filter(d => d !== '.')
        .sort((a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b)); // 깊은 폴더부터
    const result = { done: 0, skipped: 0, failed: 0, pending: 0, interrupted: false };

    // 없어진 폴더의 요약을 지웁니다.
    for (const rel of store.listDirRecordPaths(root)) if (!tree.has(rel)) store.removeDirRecord(root, rel);

    for (const dir of dirs) {
        const children = childrenOf(root, dir, tree.get(dir), records);
        const inputHash = store.hashContent(JSON.stringify([INDEX_PROMPT_VERSION, children.map(c => [c.name, c.type, c.role])]));
        const previous = store.readDirRecord(root, dir);
        if (previous?.input_hash === inputHash) { result.skipped++; continue; }
        if (!children.some(c => c.role)) continue; // 하위 요약이 하나도 없으면 아직 쓸 내용이 없음

        let summary;
        if (children.length === 1) {
            // 항목이 하나뿐인 폴더는 모델 없이 그 항목의 요약을 그대로 씁니다.
            summary = { role: children[0].role, keywords: children[0].keywords };
        } else {
            if (!canUseModel || result.interrupted) { result.pending++; continue; }
            try {
                summary = await summarizeDir(dir, children);
            } catch (err) {
                if (err instanceof ModelUnavailableError) { result.interrupted = true; result.pending++; continue; }
                result.failed++;
                result.pending++;
                log(`폴더 요약 실패 ${dir}/: ${err.message}`);
                continue;
            }
        }

        store.writeDirRecord(root, {
            path: dir,
            input_hash: inputHash,
            role: summary.role,
            keywords: summary.keywords,
            children: children.map(({ name, type, role }) => ({ name, type, role })),
            prompt_version: INDEX_PROMPT_VERSION,
            model: children.length === 1 ? null : LLM_MODEL,
            generated_at: now(),
        });
        result.done++;
    }
    if (result.done || result.failed) log(`폴더 요약 ${result.done}개${result.failed ? `, 실패 ${result.failed}개` : ''} (변화 없음 ${result.skipped}개)`);
    return { ...result, tree };
}

// ── 4. 개요 ──────────────────────────────────────────────

function readExtras(files) {
    const pick = (re) => files.find(f => re.test(f.path));
    return [pick(/^package\.json$/i), pick(/^Cargo\.toml$/i), pick(/^readme\.md$/i)]
        .filter(Boolean)
        .map(f => ({ name: f.path, text: f.text.length > EXTRA_MAX_CHARS ? `${f.text.slice(0, EXTRA_MAX_CHARS)}\n...(이하 생략)` : f.text }));
}

/** 폴더 지도: 모델이 아니라 디렉터리 요약에서 그대로 만듭니다. */
function folderMap(root, tree, records) {
    const lines = [];
    const walk = (dir, depth) => {
        for (const child of childrenOf(root, dir, tree.get(dir), records)) {
            if (child.type === 'file' && depth > 0) continue; // 하위 폴더의 파일은 get_dir_summary로
            const indent = '  '.repeat(depth);
            let rel = childPath(dir, child.name);
            let role = child.role;
            if (child.type === 'dir') {
                // 폴더 하나만 든 폴더는 한 줄로 합칩니다. (예: Obsidian_Vault/.obsidian/)
                while (tree.get(rel).files.length === 0 && tree.get(rel).dirs.size === 1) {
                    rel = childPath(rel, [...tree.get(rel).dirs][0]);
                    role = store.readDirRecord(root, rel)?.role ?? role;
                }
            }
            lines.push(`${indent}- \`${rel}${child.type === 'dir' ? '/' : ''}\` ${role || '(요약 없음)'}`);
            if (child.type === 'dir' && depth + 1 < MAP_DEPTH) walk(rel, depth + 1);
        }
    };
    walk('.', 0);
    return lines.join('\n');
}

/**
 * 개요 = 모델이 쓴 본문 + 인덱서가 만든 폴더 지도.
 * 본문은 최상위 항목이나 참고 파일이 바뀔 때만 다시 쓰고(meta.overview_body에 보관),
 * 폴더 지도는 실행할 때마다 디렉터리 요약에서 다시 만듭니다.
 */
async function updateOverview(root, files, records, tree, canUseModel) {
    const topLevel = childrenOf(root, '.', tree.get('.'), records);
    const extras = readExtras(files);
    const inputHash = store.hashContent(JSON.stringify([INDEX_PROMPT_VERSION, topLevel.map(c => [c.name, c.role]), extras]));
    const meta = store.readMeta(root);
    const repoName = path.basename(root);

    let status = 'unchanged';
    let body = meta.overview_body ?? null;
    let bodyDate = meta.overview_generated_at ?? null;
    if (meta.overview_hash !== inputHash || !body) {
        if (!canUseModel) status = 'skipped';
        else {
            try {
                body = await writeOverviewText(repoName, topLevel, extras);
                bodyDate = now();
                store.writeMeta(root, { ...store.readMeta(root), overview_hash: inputHash, overview_body: body, overview_generated_at: bodyDate });
                status = 'written';
            } catch (err) {
                status = err instanceof ModelUnavailableError ? 'interrupted' : 'failed';
                if (status === 'failed') log(`개요 작성 실패: ${err.message}`);
            }
        }
    }

    const summarized = [...records.values()].filter(r => r.summary).length;
    store.writeOverview(root, [
        `# ${repoName} 개요`,
        '',
        `> 파일 ${records.size}개 중 ${summarized}개 요약됨.${bodyDate ? ` 본문은 로컬 모델(${LLM_MODEL})이 ${bodyDate.slice(0, 10)}에 작성.` : ''} 요약은 범위를 좁히는 용도이며, 수정 전에는 원본을 확인하세요.`,
        '',
        body ?? '(개요 본문은 모델 서버를 켠 뒤 indexer build를 실행하면 생성됩니다)',
        '',
        '## 폴더 지도',
        '',
        '더 깊은 폴더와 각 폴더의 파일은 get_dir_summary로 확인하세요.',
        '',
        folderMap(root, tree, records),
        '',
    ].join('\n'));
    return status;
}

// ── 5. 검색 목록 ─────────────────────────────────────────

function writeSearchList(root, records, tree) {
    const list = [
        ...[...tree.keys()].filter(d => d !== '.').sort().map(dir => {
            const rec = store.readDirRecord(root, dir);
            return { path: dir, type: 'dir', role: rec?.role ?? null, keywords: rec?.keywords ?? [], symbols: [], imports: [] };
        }),
        ...[...records.values()].sort((a, b) => a.path.localeCompare(b.path)).map(r => ({
            path: r.path,
            type: 'file',
            role: r.summary?.role ?? null,
            keywords: r.summary?.keywords ?? [],
            symbols: r.facts.symbols.map(s => s.name),
            hash: r.hash, // 인덱싱 뒤 바뀐 파일을 찾는 데 씁니다 (freshness.js)
            ...(r.summary && r.summary_hash !== r.hash ? { summary_stale: true } : {}),
            imports: r.facts.imports, // 조회 때 "이 파일을 가져다 쓰는 파일"을 계산하는 데 씁니다
        })),
    ];
    store.writeSearchList(root, list);
}

// ── build ────────────────────────────────────────────────

async function build(repoArg = '.', options = {}) {
    const root = path.resolve(repoArg);
    listTrackedFiles(root); // git 저장소가 아니면 .index/ 를 만들기 전에 멈춥니다
    const release = store.acquireBuildLock(root);
    if (!release) { log(`이미 다른 인덱싱이 진행 중이라 건너뜁니다: ${root}`); return; }
    try { await buildLocked(root, options); } finally { release(); }
}

async function buildLocked(root, { factsOnly = false } = {}) {
    const config = store.readConfig(root);
    const startedAt = Date.now();
    const factsAt = now(); // 파일을 읽기 전 시각이어야, 읽는 도중 바뀐 파일도 "바뀜"으로 잡힙니다

    const { files, skipped } = collectFiles(root, Array.isArray(config.exclude) ? config.exclude : []);
    log(root);
    log(`대상 파일 ${files.length}개${skipped.length ? `, 크기 때문에 제외 ${skipped.length}개` : ''}`);
    for (const s of skipped) log(`제외: ${s.path} (${s.reason})`);

    // 중간에 끊겨도 MCP 서버가 인덱스를 찾을 수 있도록 meta를 먼저 씁니다.
    store.writeMeta(root, { ...store.readMeta(root), status: 'running', started_at: now() });

    const { records, counts } = updateFacts(root, files);
    log(`새 파일 ${counts.added}, 바뀐 파일 ${counts.changed}, 그대로 ${counts.unchanged}, 지움 ${counts.removed}`);

    // 요약이 끝나기 전에도 조회 툴이 새 선언과 줄 번호를 볼 수 있도록 검색 목록을 먼저 갱신합니다.
    writeSearchList(root, records, buildTree([...records.keys()]));
    store.writeMeta(root, { ...store.readMeta(root), facts_at: factsAt });

    let canUseModel = !factsOnly;
    if (canUseModel && !(await checkModelServer())) {
        log('모델 서버에 연결할 수 없어 요약은 건너뜁니다. 서버를 켠 뒤 다시 실행하면 이어서 진행합니다.');
        canUseModel = false;
    }

    let interrupted = false;
    let failed = 0;
    if (canUseModel) {
        const r = await summarizeFiles(root, files, records);
        interrupted = r.interrupted;
        failed += r.failed;
        if (interrupted) canUseModel = false;
    }

    const dirs = await summarizeDirs(root, records, canUseModel);
    failed += dirs.failed;
    if (dirs.interrupted) { interrupted = true; canUseModel = false; }

    const overview = await updateOverview(root, files, records, dirs.tree, canUseModel);
    if (overview === 'written') log('개요 작성 완료');
    if (overview === 'interrupted') interrupted = true;

    writeSearchList(root, records, dirs.tree);

    const pending = [...records.values()].filter(needsSummary).length;
    store.writeMeta(root, {
        ...store.readMeta(root),
        status: interrupted ? 'interrupted' : 'done',
        finished_at: now(),
        model: LLM_MODEL,
        prompt_version: INDEX_PROMPT_VERSION,
        file_count: records.size,
        pending_summary_count: pending,
        pending_dir_count: dirs.pending,
        overview_pending: ['skipped', 'interrupted', 'failed'].includes(overview),
    });

    log(`끝 (${formatDuration(Date.now() - startedAt)}). 요약이 남은 파일 ${pending}개${failed ? `, 실패 ${failed}개` : ''}`);
}

// ── measure ──────────────────────────────────────────────

function measure(args, flags) {
    if (flags.has('--list')) {
        const { dir, sessions } = listSessions(args[0] ?? '.');
        if (sessions.length === 0) { console.log(`세션 기록이 없습니다: ${dir}`); return; }
        for (const s of sessions) {
            const when = s.mtime.toLocaleString('sv-SE').slice(0, 16);
            console.log(`${s.id}  ${when}  ${s.title.replace(/\s+/g, ' ').slice(0, 60)}`);
        }
        return;
    }
    if (args.length === 0) throw new Error('세션 ID나 기록 파일을 주세요. (목록: indexer measure --list)');

    const stats = args.map(arg => {
        const file = resolveTranscript(arg);
        if (!file) throw new Error(`세션 기록을 찾을 수 없습니다: ${arg}`);
        return analyzeSession(file);
    });
    console.log(formatReport(stats, { showFiles: flags.has('--files') }));
}

const [command, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter(a => a.startsWith('-')));
const args = rest.filter(a => !a.startsWith('-'));
try {
    if (command === 'build') await build(args[0], { factsOnly: flags.has('--facts-only') });
    else if (command === 'hook' && args[0] === 'install') installHooks(args[1] ?? '.', log);
    else if (command === 'hook' && args[0] === 'remove') removeHooks(args[1] ?? '.', log);
    else if (command === 'eval') runEval(args[0], { verbose: flags.has('-v'), save: flags.has('--save') });
    else if (command === 'measure') measure(args, flags);
    else { console.log(USAGE); process.exitCode = command ? 1 : 0; }
} catch (err) {
    console.error(`[인덱서] 실패: ${err.message}`);
    process.exitCode = 1;
}
