// <repo>/.index/ 읽기·쓰기
// 인덱서(쓰기)와 MCP 서버(읽기)가 함께 씁니다. 모델이나 서버 설정에 의존하지 않으므로
// 이 파일만 import하면 두 서버가 꺼져 있어도 인덱스를 읽을 수 있습니다.
//
// 구조
//   .index/overview.md          레포 개요
//   .index/files/<path>.json    파일 요약 { path, hash, facts, summary, summary_hash, prompt_version, model, generated_at }
//   .index/dirs/<path>.json     디렉터리 요약
//   .index/search.json          검색용 축약본
//   .index/meta.json            마지막 실행 정보
//   .index/build.lock           인덱싱 중인 프로세스 ID (동시 실행 방지)
//   .index/config.json          (선택, 사용자가 작성) 추가 제외 패턴 등
//
// 파일 요약의 hash는 facts를 뽑은 시점의 원본 해시, summary_hash는 summary를 쓴 시점의 원본 해시입니다.
// 원본이 바뀌면 facts는 바로 다시 뽑고, summary는 다음 요약 때까지 이전 것을 유지합니다(stale로 표시).
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export const INDEX_DIR_NAME = '.index';

export const hashContent = (buffer) => `sha256:${crypto.createHash('sha256').update(buffer).digest('hex')}`;

// 레포 기준 상대 경로를 슬래시 형식으로 통일합니다.
export const toPosix = (p) => p.split(path.sep).join('/');

/**
 * startDir에서 위로 올라가며 .index/ 가 있는 폴더(레포 루트)를 찾습니다. 없으면 null.
 */
export function findIndexRoot(startDir) {
    let dir = path.resolve(startDir);
    while (true) {
        if (fs.existsSync(path.join(dir, INDEX_DIR_NAME, 'meta.json'))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) return null;
        dir = parent;
    }
}

/**
 * 레포 기준 상대 경로를 정규화합니다. 레포 밖을 가리키면 null.
 * (MCP 툴 입력을 그대로 경로에 쓰지 않기 위한 검사)
 */
export function normalizeRel(root, rel) {
    const input = String(rel || '').trim();
    // 절대 경로는 그대로, 상대 경로는 앞의 슬래시를 떼고 레포 기준으로 해석합니다. ("/src/a.ts" → "src/a.ts")
    const abs = path.isAbsolute(input) && !/^[/\\][^/\\]/.test(input) ? path.resolve(input) : path.resolve(root, input.replace(/^[/\\]+/, ''));
    const relative = path.relative(root, abs);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
    return toPosix(relative);
}

const indexPath = (root, ...parts) => path.join(root, INDEX_DIR_NAME, ...parts);

function readJson(file, fallback = null) {
    try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return fallback; }
}

// 임시 파일에 쓴 뒤 이름을 바꿔, 중간에 끊겨도 깨진 JSON이 남지 않게 합니다.
function writeAtomic(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, 'utf-8');
    fs.renameSync(tmp, file);
}

const writeJson = (file, data) => writeAtomic(file, `${JSON.stringify(data, null, 2)}\n`);

// 파일을 지운 뒤 비어 버린 상위 폴더를 stopDir 전까지 정리합니다.
function removeWithEmptyParents(file, stopDir) {
    fs.rmSync(file, { force: true });
    let dir = path.dirname(file);
    while (dir.startsWith(stopDir) && dir !== stopDir) {
        try { fs.rmdirSync(dir); } catch { return; } // 비어 있지 않으면 중단
        dir = path.dirname(dir);
    }
}

// ── 파일 요약 ────────────────────────────────────────────

const fileRecordPath = (root, rel) => indexPath(root, 'files', `${rel}.json`);

export const readFileRecord = (root, rel) => readJson(fileRecordPath(root, rel));
export const writeFileRecord = (root, record) => writeJson(fileRecordPath(root, record.path), record);
export const removeFileRecord = (root, rel) => removeWithEmptyParents(fileRecordPath(root, rel), indexPath(root, 'files'));

/** 저장된 모든 파일 요약의 상대 경로 */
export function listFileRecordPaths(root) {
    const base = indexPath(root, 'files');
    if (!fs.existsSync(base)) return [];
    return fs.readdirSync(base, { recursive: true, withFileTypes: true })
        .filter(e => e.isFile() && e.name.endsWith('.json'))
        .map(e => toPosix(path.relative(base, path.join(e.parentPath, e.name))).slice(0, -'.json'.length));
}

/**
 * 원본 파일과 저장된 요약을 비교합니다.
 * @returns {'missing' | 'stale' | 'fresh' | 'pending'}
 *   missing: 원본 파일이 없음 / stale: 요약 이후 원본이 바뀜 / pending: 아직 요약 전 / fresh: 최신
 */
export function summaryStatus(root, record) {
    const abs = path.join(root, record.path);
    if (!fs.existsSync(abs)) return 'missing';
    if (!record.summary) return 'pending';
    return hashContent(fs.readFileSync(abs)) === record.summary_hash ? 'fresh' : 'stale';
}

// ── 디렉터리 요약 ────────────────────────────────────────

const dirRecordPath = (root, rel) => indexPath(root, 'dirs', `${rel}.json`);

export const readDirRecord = (root, rel) => readJson(dirRecordPath(root, rel));
export const writeDirRecord = (root, record) => writeJson(dirRecordPath(root, record.path), record);
export const removeDirRecord = (root, rel) => removeWithEmptyParents(dirRecordPath(root, rel), indexPath(root, 'dirs'));

export function listDirRecordPaths(root) {
    const base = indexPath(root, 'dirs');
    if (!fs.existsSync(base)) return [];
    return fs.readdirSync(base, { recursive: true, withFileTypes: true })
        .filter(e => e.isFile() && e.name.endsWith('.json'))
        .map(e => toPosix(path.relative(base, path.join(e.parentPath, e.name))).slice(0, -'.json'.length));
}

// ── 개요, 검색 목록, 메타, 설정 ─────────────────────────

export function readOverview(root) {
    try { return fs.readFileSync(indexPath(root, 'overview.md'), 'utf-8'); } catch { return null; }
}
export const writeOverview = (root, text) => writeAtomic(indexPath(root, 'overview.md'), text);

export const readSearchList = (root) => readJson(indexPath(root, 'search.json'), []);
export const writeSearchList = (root, list) => writeJson(indexPath(root, 'search.json'), list);

export const readMeta = (root) => readJson(indexPath(root, 'meta.json'), {});
export const writeMeta = (root, meta) => writeJson(indexPath(root, 'meta.json'), meta);

/**
 * 인덱싱을 한 번에 하나만 돌리기 위한 잠금. 이미 다른 프로세스가 인덱싱 중이면 null, 아니면 잠금을 푸는 함수.
 * 강제 종료로 남은 잠금은 그 프로세스가 없으면 무시합니다.
 */
export function acquireBuildLock(root) {
    const file = indexPath(root, 'build.lock');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
            return () => fs.rmSync(file, { force: true });
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            if (isLocked(root)) return null;
            fs.rmSync(file, { force: true });
        }
    }
    return null;
}

/** 살아 있는 프로세스가 인덱싱 중인지 */
export function isLocked(root) {
    let pid;
    try { pid = Number(fs.readFileSync(indexPath(root, 'build.lock'), 'utf-8')); } catch { return false; }
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/** 사용자가 작성하는 설정. { exclude: ["glob", ...] } */
export const readConfig = (root) => readJson(indexPath(root, 'config.json'), {});
