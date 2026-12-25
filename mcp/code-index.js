// 코드 인덱스(<repo>/.index/) 조회 툴
// 인덱서(indexer build)가 만든 파일만 읽습니다. 모델 서버나 위키 서버가 꺼져 있어도 동작합니다.
//
// 토큰을 아끼기 위해 응답은 짧게, 필요한 만큼만 계층을 내려가게 합니다.
//   get_overview → search_index / get_dir_summary → get_file_summary → (원본은 Read/Serena로)
//
// 레포 위치는 ① repo 인자 → ② MCP roots(클라이언트가 알려주는 작업 폴더) → ③ 서버 프로세스의 cwd 순으로,
// 각 위치에서 위로 올라가며 .index/ 를 찾습니다.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import * as store from '../indexer/store.js';
import { checkFreshness } from '../indexer/freshness.js';
import { scoreFieldsBalanced, splitTerms } from './score.js';

const ROLE_MAX_CHARS = 160;     // 목록에 보여줄 역할 길이
const DIR_MAX_ITEMS = 60;       // get_dir_summary 에 보여줄 최대 항목 수
const FILE_MAX_SYMBOLS = 60;    // get_file_summary 에 보여줄 최대 심볼 수
const ROOTS_TIMEOUT_MS = 2000;
const STALE_MAX_NAMES = 5;      // 바뀐 파일 경고에 이름을 적을 최대 개수
// 테스트 파일 (기능을 찾을 때는 대개 원본이 목적이므로 검색 순위를 낮춥니다)
export const TEST_FILE = /(^|\/)(__tests__|tests?)\/|\.(test|spec|testkit)\.[^/]+$|_test\.(go|rs|py)$|(^|\/)tests?\.rs$/;
// 동작(로직)이 없는 보조 파일: 타입 정의, 스타일, 데이터, 문서
const SUPPORT_FILE = /(^|\/)(types?|typings|mocks?|__mocks__|fixtures?)\/|\.d\.ts$|\.(css|scss|sass|less|json|md|ya?ml|svg)$/i;

const textResult = (text) => ({ content: [{ type: 'text', text }] });

// 첫 문장만, 그래도 길면 자릅니다.
function shortRole(role) {
    if (!role) return '(요약 없음)';
    const first = role.split(/(?<=\.)\s/)[0];
    return first.length > ROLE_MAX_CHARS ? `${first.slice(0, ROLE_MAX_CHARS)}...` : first;
}

const parentOf = (rel) => path.posix.dirname(rel);

// ── 레포 위치 찾기 ───────────────────────────────────────

async function rootsFromClient(mcpServer) {
    const lowLevel = mcpServer.server;
    if (!lowLevel.getClientCapabilities()?.roots) return [];
    try {
        const { roots } = await lowLevel.listRoots(undefined, { timeout: ROOTS_TIMEOUT_MS });
        return roots.map(r => r.uri).filter(u => u.startsWith('file:')).map(u => fileURLToPath(u));
    } catch {
        return [];
    }
}

/**
 * @returns {Promise<{root: string|null, tried: string[]}>}
 */
export async function resolveIndexRoot(repo, mcpServer) {
    const candidates = repo ? [repo] : [...(mcpServer ? await rootsFromClient(mcpServer) : []), process.cwd()];
    for (const dir of candidates) {
        const root = store.findIndexRoot(dir);
        if (root) return { root, tried: candidates };
    }
    return { root: null, tried: candidates };
}

const noIndexMessage = (tried) =>
    `이 레포에는 코드 인덱스가 없습니다 (확인한 위치: ${tried.join(', ')}). `
    + '레포에서 `indexer build .`을 실행하면 만들어집니다. 다른 위치라면 repo 인자로 레포 경로를 넘기세요.';

// ── 조회 (MCP 없이도 테스트할 수 있도록 root를 받는 순수 함수) ──

function statusLine(root) {
    const meta = store.readMeta(root);
    const parts = [];
    if (meta.finished_at) parts.push(`마지막 인덱싱 ${meta.finished_at.slice(0, 16).replace('T', ' ')} (UTC)`);
    if (meta.status === 'running') parts.push('인덱싱 진행 중');
    if (meta.status === 'interrupted') parts.push('지난 인덱싱이 중간에 멈춤');
    if (meta.pending_summary_count > 0) parts.push(`요약이 남은 파일 ${meta.pending_summary_count}개`);
    return parts.length ? `(${parts.join(', ')})` : '';
}

/** 인덱싱 뒤 바뀐 파일 경고. 없으면 빈 문자열. */
function staleLine({ changed, added, removed }) {
    const counts = [['바뀐', changed], ['새', added], ['없어진', removed]].filter(([, l]) => l.length).map(([label, l]) => `${label} 파일 ${l.length}개`);
    if (counts.length === 0) return '';
    const names = [...changed, ...added, ...removed];
    const more = names.length > STALE_MAX_NAMES ? ` ...외 ${names.length - STALE_MAX_NAMES}개` : '';
    return `⚠ 마지막 인덱싱 뒤 ${counts.join(', ')}: ${names.slice(0, STALE_MAX_NAMES).join(', ')}${more}. 이 파일들은 원본을 확인하세요.`;
}

export function getOverview(root) {
    const overview = store.readOverview(root);
    const status = statusLine(root);
    if (!overview) return `아직 개요가 없습니다. ${status}\n레포에서 \`indexer build .\`을 실행하세요.`;
    return [overview.trim(), status, staleLine(checkFreshness(root))].filter(Boolean).join('\n\n');
}

export function getDirSummary(root, dirPath) {
    const rel = store.normalizeRel(root, dirPath || '.');
    if (rel === null) return { text: `레포 밖의 경로입니다: ${dirPath}`, isError: true };
    const dir = rel === '' ? '.' : rel;

    const list = store.readSearchList(root);
    const children = list.filter(e => parentOf(e.path) === dir);
    const record = dir === '.' ? null : store.readDirRecord(root, dir);
    if (children.length === 0 && !record) {
        return { text: `인덱스에 없는 폴더입니다: ${dir}/ (폴더 이름이 맞는지, 인덱싱 대상인지 확인하세요)`, isError: true };
    }

    const lines = [`# ${dir === '.' ? '(레포 루트)' : `${dir}/`}`];
    if (record?.role) lines.push('', record.role);
    if (record?.keywords?.length) lines.push(`키워드: ${record.keywords.join(', ')}`);

    const dirs = children.filter(e => e.type === 'dir');
    const files = children.filter(e => e.type === 'file');
    const shown = [...dirs, ...files].slice(0, DIR_MAX_ITEMS);
    lines.push('', `## 안에 있는 것 (폴더 ${dirs.length}개, 파일 ${files.length}개)`);
    for (const e of shown) lines.push(`- ${path.posix.basename(e.path)}${e.type === 'dir' ? '/' : ''}: ${shortRole(e.role)}`);
    if (children.length > shown.length) lines.push(`- ...외 ${children.length - shown.length}개 (search_index로 좁혀 보세요)`);

    return { text: lines.join('\n') };
}

export function getFileSummary(root, filePath) {
    const rel = store.normalizeRel(root, filePath);
    if (!rel) return { text: `레포 밖의 경로이거나 비어 있습니다: ${filePath}`, isError: true };

    const record = store.readFileRecord(root, rel);
    const abs = path.join(root, rel);
    if (!record) {
        const why = fs.existsSync(abs) ? '새 파일이거나 인덱싱 제외 대상입니다' : '파일이 없습니다';
        return { text: `인덱스에 없는 파일입니다: ${rel} (${why}). 원본을 직접 읽으세요.`, isError: true };
    }

    const currentHash = fs.existsSync(abs) ? store.hashContent(fs.readFileSync(abs)) : null;
    const warnings = [];
    if (!currentHash) warnings.push('⚠ 원본 파일이 없습니다(삭제 또는 이동). 인덱스가 오래됐습니다.');
    else if (currentHash !== record.hash) warnings.push('⚠ 마지막 인덱싱 뒤 파일이 바뀌었습니다. 줄 번호와 요약이 맞지 않을 수 있으니 원본을 확인하세요.');
    else if (record.summary && record.summary_hash !== record.hash) warnings.push('⚠ 아래 요약은 이전 버전 기준입니다. 코드에서 추출한 정보는 최신입니다.');

    const { facts, summary } = record;
    const lines = [`# ${rel}`, ...warnings];

    lines.push('', `## 코드에서 추출 (${facts.lines}줄)`);
    if (facts.symbols.length) {
        const shown = facts.symbols.slice(0, FILE_MAX_SYMBOLS).map(s => `${s.name}(${s.kind}) ${s.line}줄`);
        lines.push(`선언: ${shown.join(', ')}${facts.symbols.length > shown.length ? ` ...외 ${facts.symbols.length - shown.length}개` : ''}`);
    }
    if (facts.imports.length) lines.push(`가져오는 파일: ${facts.imports.join(', ')}`);
    const usedBy = store.readSearchList(root).filter(e => e.imports?.includes(rel)).map(e => e.path);
    if (usedBy.length) lines.push(`이 파일을 가져다 쓰는 파일: ${usedBy.join(', ')}`);
    if (facts.packages.length) lines.push(`외부 패키지: ${facts.packages.join(', ')}`);

    if (summary) {
        lines.push('', '## 모델 요약 (범위를 좁히는 용도. 수정 전에는 원본 확인)');
        lines.push(`역할: ${summary.role}`);
        if (summary.side_effects.length) lines.push(`부수효과: ${summary.side_effects.join(' / ')}`);
        if (summary.notes.length) lines.push(`주의: ${summary.notes.join(' / ')}`);
        if (summary.keywords.length) lines.push(`키워드: ${summary.keywords.join(', ')}`);
    } else {
        lines.push('', '## 모델 요약', '(아직 없음. 코드에서 추출한 정보만 있습니다)');
    }
    return { text: lines.join('\n') };
}

// 경로 > 심볼 이름 = 키워드 > 역할 순으로 가중치
export function rankIndex(list, query, limit = 5) {
    const terms = splitTerms(query);
    return list
        .map(e => {
            const score = scoreFieldsBalanced([
                { text: e.path.toLowerCase(), weight: 6 },
                { items: e.symbols.map(s => s.toLowerCase()), weight: 5 },
                { items: e.keywords.map(k => k.toLowerCase()), weight: 5, ordered: true },
                { text: (e.role || '').toLowerCase(), weight: 2 },
            ], terms);
            // 파일을 폴더보다 약간 우선하고(결국 읽을 것은 파일이므로), 테스트 파일은 낮춥니다.
            // 타입 정의, 스타일, 데이터, 문서 파일도 동작이 들어 있는 코드 파일보다 조금 낮춥니다.
            const weight = e.type === 'dir' ? 0.8 : TEST_FILE.test(e.path) ? 0.4 : SUPPORT_FILE.test(e.path) ? 0.7 : 1;
            return { e, score: score * weight };
        })
        .filter(r => r.score > 0)
        .sort((a, b) => b.score - a.score || a.e.path.localeCompare(b.e.path))
        // 항목이 하나뿐인 폴더는 그 항목과 설명이 같으므로, 이미 나온 설명과 같은 폴더는 뺍니다.
        .filter((r, i, all) => r.e.type === 'file' || !r.e.role || !all.slice(0, i).some(p => p.e.role === r.e.role))
        .slice(0, limit)
        .map(r => r.e);
}

export function searchIndex(root, query, limit = 5) {
    const terms = splitTerms(query);
    if (terms.length === 0) return { text: '검색어가 비어 있습니다.', isError: true };

    const list = store.readSearchList(root);
    const results = rankIndex(list, query, limit);
    const fresh = checkFreshness(root, list);
    const stale = staleLine(fresh);
    const mark = (e) => (fresh.changed.includes(e.path) ? ' (⚠ 인덱싱 뒤 바뀜)' : fresh.removed.includes(e.path) ? ' (⚠ 없어진 파일)' : e.summary_stale ? ' (설명은 이전 버전 기준)' : '');

    const fileCount = list.filter(e => e.type === 'file').length;
    if (results.length === 0) {
        return { text: `"${query}"에 맞는 항목이 없습니다 (파일 ${fileCount}개). 다른 단어(한글/영어, 함수 이름)로 다시 찾거나 get_overview로 구조를 보세요.${stale ? `\n\n${stale}` : ''}` };
    }

    const lines = results.map((e, i) => {
        const matched = e.symbols.filter(s => terms.some(t => s.toLowerCase().includes(t))).slice(0, 5);
        return `${i + 1}. ${e.path}${e.type === 'dir' ? '/' : ''}${mark(e)}\n   ${shortRole(e.role)}${matched.length ? `\n   맞은 심볼: ${matched.join(', ')}` : ''}`;
    });
    return { text: `검색 결과 ${results.length}개 (파일 ${fileCount}개 중)\n\n${lines.join('\n\n')}${stale ? `\n\n${stale}` : ''}` };
}

// ── MCP 툴 등록 ──────────────────────────────────────────

const repoArg = z.string().optional()
    .describe('레포 경로 (생략하면 현재 작업 폴더에서 찾음). "인덱스가 없다"는 응답을 받았을 때만 현재 작업 폴더의 절대 경로를 넣으세요.');

export function registerCodeIndexTools(server) {
    const withRoot = (fn) => async (args) => {
        const { root, tried } = await resolveIndexRoot(args.repo, server);
        if (!root) return textResult(noIndexMessage(tried));
        const out = fn(root, args);
        return typeof out === 'string' ? textResult(out) : { ...textResult(out.text), ...(out.isError ? { isError: true } : {}) };
    };

    server.registerTool(
        'get_overview',
        {
            title: '코드 인덱스: 레포 개요',
            description: '현재 레포의 개요(무엇을 하는 프로젝트인지, 주요 흐름, 진입점, 폴더 지도)를 돌려줍니다. '
                + '로컬 모델이 미리 만든 요약이라 원본 파일을 여러 개 여는 것보다 훨씬 적은 토큰으로 구조를 파악할 수 있습니다. '
                + '낯선 레포에서 작업을 시작할 때, 어디부터 봐야 할지 모를 때 먼저 사용하세요. 인덱스가 없는 레포면 한 줄로 알려줍니다.',
            inputSchema: { repo: repoArg },
        },
        withRoot((root) => getOverview(root)),
    );

    server.registerTool(
        'get_dir_summary',
        {
            title: '코드 인덱스: 폴더 요약',
            description: '폴더 하나의 역할과, 안에 있는 하위 폴더·파일의 한 줄 역할 목록을 돌려줍니다. '
                + 'get_overview의 폴더 지도에서 더 내려가 볼 때 사용하세요.',
            inputSchema: {
                path: z.string().describe('레포 기준 폴더 경로 (예: "src/stream"). 루트는 "."'),
                repo: repoArg,
            },
        },
        withRoot((root, { path: p }) => getDirSummary(root, p)),
    );

    server.registerTool(
        'get_file_summary',
        {
            title: '코드 인덱스: 파일 요약',
            description: '파일 하나를 열기 전에 무엇이 들어 있는지 확인합니다. '
                + '코드에서 직접 추출한 정보(선언과 줄 번호, 가져오는 파일, 이 파일을 쓰는 파일)와 모델 요약(역할, 부수효과, 주의할 점)을 구분해 돌려줍니다. '
                + '줄 번호로 필요한 부분만 읽을 수 있습니다. 파일이 인덱싱 뒤 바뀌었으면 경고가 붙으니 그때는 원본을 확인하세요. '
                + '요약만 보고 코드를 수정하지 말고, 수정 전에는 반드시 원본을 읽으세요.',
            inputSchema: {
                path: z.string().describe('레포 기준 파일 경로 (예: "src/stream/reconnect.ts")'),
                repo: repoArg,
            },
        },
        withRoot((root, { path: p }) => getFileSummary(root, p)),
    );

    server.registerTool(
        'search_index',
        {
            title: '코드 인덱스: 검색',
            description: '"재연결 로직은 어디 있지?"처럼 기능은 알지만 파일이나 함수 이름을 모를 때, 관련 파일과 폴더를 찾습니다. '
                + '경로, 함수/클래스 이름, 키워드, 역할 설명에서 검색해 상위 몇 개만 짧게 돌려줍니다. '
                + '이름을 이미 안다면 Grep이나 심볼 검색이 더 정확합니다.',
            inputSchema: {
                query: z.string().describe('검색어. 공백으로 구분한 단어 몇 개. 한글과 영어를 섞어도 됩니다 (예: "재연결 reconnect retry")'),
                limit: z.number().int().min(1).max(20).optional().describe('돌려줄 항목 수 (기본 5)'),
                repo: repoArg,
            },
        },
        withRoot((root, { query, limit }) => searchIndex(root, query, limit)),
    );
}
