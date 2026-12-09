// 코드에서 사실(facts)을 직접 뽑습니다. 모델을 쓰지 않으므로 틀리지 않고 비용도 들지 않습니다.
//   lines    : 줄 수
//   symbols  : 최상위 선언 [{ name, kind, line }]
//   imports  : 이 레포 안의 다른 파일 경로 (해석에 성공한 것만)
//   packages : 외부 패키지/크레이트 이름
//
// 1차는 정규식 기반이라 JS/TS/Vue/Rust만 지원합니다. 다른 확장자는 lines만 채웁니다.
// 정규식이라 놓치는 선언이 있을 수 있지만, 있는 것으로 나온 심볼은 실제로 그 줄에 있습니다.
import path from 'path';

const MAX_SYMBOLS = 200;

const JS_EXT = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx'];
const RESOLVE_EXT = [...JS_EXT, '.vue', '.json', '.d.ts'];

// ── JS / TS ──────────────────────────────────────────────

// 들여쓰기 없는 최상위 선언만 잡습니다. (중첩 함수까지 잡으면 목록이 지저분해짐)
const JS_SYMBOL_RULES = [
    [/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, 'function'],
    [/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, 'class'],
    [/^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/, 'interface'],
    [/^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*>)?\s*=/, 'type'],
    [/^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, 'enum'],
    [/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, 'variable'],
];

function jsSymbols(lines, lineOffset = 0) {
    const symbols = [];
    lines.forEach((line, i) => {
        for (const [re, kind] of JS_SYMBOL_RULES) {
            const m = line.match(re);
            if (!m) continue;
            // const f = (...) => / const f = async x => / const f = function  는 함수로 표시
            const isFn = kind === 'variable' && /=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|\($)/.test(line);
            symbols.push({ name: m[1], kind: isFn ? 'function' : kind, line: i + 1 + lineOffset });
            break;
        }
    });
    return symbols;
}

// import ... from 'x' / import 'x' / export ... from 'x' / require('x') / import('x')
const JS_IMPORT_RE = /(?:^|[^\w$.])(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|(?:^|[^\w$.])import\s*['"]([^'"]+)['"]|(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;

function jsSpecifiers(text) {
    return [...text.matchAll(JS_IMPORT_RE)].map(m => m[1] || m[2] || m[3]);
}

// 'lodash/fp' → lodash, '@scope/pkg/x' → @scope/pkg, 'node:fs' → node:fs
function packageName(spec) {
    if (spec.startsWith('node:')) return spec;
    const parts = spec.split('/');
    return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

// ── tsconfig / jsconfig 의 paths 별칭 ───────────────────

// tsconfig는 주석과 끝 쉼표를 허용하므로, 문자열 밖의 주석과 끝 쉼표를 지운 뒤 해석합니다.
function parseJsonc(text) {
    let out = '';
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (c === '"') {
            const end = text.indexOf('"', i + 1);
            let j = end;
            while (j > 0 && text[j - 1] === '\\') j = text.indexOf('"', j + 1); // 이스케이프된 따옴표 건너뛰기
            if (j < 0) j = text.length - 1;
            out += text.slice(i, j + 1);
            i = j;
        } else if (c === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') i++;
            out += '\n';
        } else if (c === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            i = end < 0 ? text.length : end + 1;
        } else out += c;
    }
    return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/**
 * 레포의 tsconfig*.json / jsconfig*.json 에서 compilerOptions.paths 를 모읍니다.
 * @param {{path: string, text: string}[]} files
 * @returns {{ aliases: {pattern: string, targets: string[]}[] }} targets는 레포 기준 경로 ('*' 포함 가능)
 */
export function buildResolveContext(files) {
    const aliases = [];
    for (const file of files) {
        if (!/(^|\/)[tj]sconfig[^/]*\.json$/i.test(file.path)) continue;
        let config;
        try { config = parseJsonc(file.text); } catch { continue; }
        const options = config?.compilerOptions ?? {};
        if (!options.paths || typeof options.paths !== 'object') continue;
        const baseDir = path.posix.join(path.posix.dirname(file.path), options.baseUrl ?? '.');
        for (const [pattern, targets] of Object.entries(options.paths)) {
            if (!Array.isArray(targets)) continue;
            aliases.push({ pattern, targets: targets.map(t => path.posix.normalize(path.posix.join(baseDir, t))) });
        }
    }
    // 같은 별칭이 여러 tsconfig에 있으면 하나로, 긴 접두어부터 맞춥니다.
    const unique = new Map();
    for (const a of aliases) if (!unique.has(a.pattern)) unique.set(a.pattern, a);
    return { aliases: [...unique.values()].sort((a, b) => b.pattern.length - a.pattern.length) };
}

/** 별칭에 맞으면 후보 경로 목록, 안 맞으면 null */
function aliasTargets(spec, aliases) {
    for (const { pattern, targets } of aliases) {
        const star = pattern.indexOf('*');
        if (star < 0) {
            if (spec === pattern) return targets;
            continue;
        }
        const prefix = pattern.slice(0, star);
        const suffix = pattern.slice(star + 1);
        if (spec.startsWith(prefix) && spec.endsWith(suffix) && spec.length >= prefix.length + suffix.length) {
            const rest = spec.slice(prefix.length, spec.length - suffix.length);
            return targets.map(t => t.replace('*', rest));
        }
    }
    return null;
}

// tsconfig에 없는 '@/x', '~/x' 같은 별칭(Nuxt, Vite)은 설정 파일을 읽지 않고 추정합니다.
// 가져오는 파일의 상위 폴더들과 그 아래 src/ 를 가까운 순서로 시도합니다.
function aliasBases(fromRel, rest) {
    const bases = [];
    let dir = path.posix.dirname(fromRel);
    while (true) {
        const prefix = dir === '.' ? '' : `${dir}/`;
        bases.push(`${prefix}${rest}`, `${prefix}src/${rest}`);
        if (dir === '.') return bases;
        dir = path.posix.dirname(dir);
    }
}

function resolveJs(fromRel, spec, fileSet, context) {
    let bases;
    const fromAlias = spec.startsWith('.') ? null : aliasTargets(spec, context.aliases);
    if (fromAlias) bases = fromAlias;
    else if (spec.startsWith('.')) bases = [path.posix.join(path.posix.dirname(fromRel), spec)];
    else if (/^[@~]{1,2}\//.test(spec)) bases = aliasBases(fromRel, spec.replace(/^[@~]{1,2}\//, ''));
    else return { pkg: packageName(spec) };

    for (const base of bases) {
        const candidates = [base, ...RESOLVE_EXT.map(e => base + e), ...RESOLVE_EXT.map(e => `${base}/index${e}`)];
        // TS에서 './a.js'로 적고 실제 파일은 a.ts인 경우
        if (/\.[mc]?js$/.test(base)) candidates.push(...['.ts', '.tsx', '.mts', '.cts'].map(e => base.replace(/\.[mc]?js$/, e)));
        const hit = candidates.find(c => fileSet.has(c));
        if (hit) return { file: hit };
    }
    return {}; // 레포 안을 가리키지만 찾지 못함 (생성 파일 등)
}

function extractJs(rel, text, fileSet, context, lineOffset = 0) {
    const lines = text.split(/\r?\n/);
    const imports = new Set();
    const packages = new Set();
    for (const spec of jsSpecifiers(text)) {
        const r = resolveJs(rel, spec, fileSet, context);
        if (r.file && r.file !== rel) imports.add(r.file);
        if (r.pkg) packages.add(r.pkg);
    }
    return { symbols: jsSymbols(lines, lineOffset), imports, packages };
}

// ── Vue ──────────────────────────────────────────────────

function extractVue(rel, text, fileSet, context) {
    const result = { symbols: [], imports: new Set(), packages: new Set() };
    for (const m of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
        const startLine = text.slice(0, m.index + m[0].indexOf('>') + 1).split(/\r?\n/).length - 1;
        const part = extractJs(rel, m[1], fileSet, context, startLine);
        result.symbols.push(...part.symbols);
        part.imports.forEach(x => result.imports.add(x));
        part.packages.forEach(x => result.packages.add(x));
    }
    return result;
}

// ── Rust ─────────────────────────────────────────────────

const RS_ITEM_RE = /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|extern\s+"[^"]*")\s+)*(fn|struct|enum|trait|type|const|static|mod|union)\s+([A-Za-z_]\w*)/;
const RS_IMPL_RE = /^(\s*)(?:unsafe\s+)?impl\b(?:\s*<[^{]*?>)?\s+(.+?)\s*(?:\bwhere\b.*)?\{?\s*$/;
const RS_MACRO_RE = /^(\s*)macro_rules!\s*([A-Za-z_]\w*)/;

// 들여쓰기 4칸 이하만 잡아서, impl 블록 안의 메서드까지만 포함합니다.
function rustSymbols(lines) {
    const symbols = [];
    lines.forEach((line, i) => {
        let m = line.match(RS_ITEM_RE);
        if (m && m[1].length <= 4) return symbols.push({ name: m[3], kind: m[2], line: i + 1 });
        m = line.match(RS_IMPL_RE);
        if (m && m[1].length === 0) return symbols.push({ name: `impl ${m[2].replace(/\s+/g, ' ')}`, kind: 'impl', line: i + 1 });
        m = line.match(RS_MACRO_RE);
        if (m && m[1].length === 0) symbols.push({ name: m[2], kind: 'macro', line: i + 1 });
    });
    return symbols;
}

// 가장 가까운 Cargo.toml 폴더의 src/ 를 크레이트 루트로 봅니다.
function crateSrcDir(rel, fileSet) {
    let dir = path.posix.dirname(rel);
    while (true) {
        const cargo = dir === '.' ? 'Cargo.toml' : `${dir}/Cargo.toml`;
        if (fileSet.has(cargo)) return dir === '.' ? 'src' : `${dir}/src`;
        if (dir === '.') return null;
        dir = path.posix.dirname(dir);
    }
}

// 모듈 경로(폴더 기준 상대)에 해당하는 파일: a/b.rs 또는 a/b/mod.rs
function rustModuleFile(dir, segments, fileSet) {
    // use crate::a::b::Item 처럼 끝이 아이템 이름일 수 있으므로 긴 경로부터 줄여 가며 찾습니다.
    for (let n = segments.length; n > 0; n--) {
        const base = [dir, ...segments.slice(0, n)].filter(s => s && s !== '.').join('/');
        for (const c of [`${base}.rs`, `${base}/mod.rs`]) if (fileSet.has(c)) return c;
    }
    return null;
}

const RUST_SKIP_CRATES = new Set(['std', 'core', 'alloc', 'self', 'super', 'crate', 'Self']);

function extractRust(rel, text, fileSet) {
    const lines = text.split(/\r?\n/);
    const imports = new Set();
    const packages = new Set();
    const srcDir = crateSrcDir(rel, fileSet);

    // mod foo;  → 이 파일의 하위 모듈 파일
    const stem = path.posix.basename(rel, '.rs');
    const modDir = ['mod', 'lib', 'main'].includes(stem) ? path.posix.dirname(rel) : `${path.posix.dirname(rel)}/${stem}`;
    for (const m of text.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/gm)) {
        const file = rustModuleFile(modDir, [m[1]], fileSet);
        if (file) imports.add(file);
    }

    // use crate::a::b  → 크레이트 안의 파일, use foo::  → 외부 크레이트
    for (const m of text.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([A-Za-z_]\w*)((?:::[A-Za-z_]\w*)*)/gm)) {
        const [, head, rest] = m;
        if (head === 'crate' && srcDir) {
            const file = rustModuleFile(srcDir, rest.split('::').filter(Boolean), fileSet);
            if (file && file !== rel) imports.add(file);
        } else if (!RUST_SKIP_CRATES.has(head)) {
            packages.add(head);
        }
    }

    return { symbols: rustSymbols(lines), imports, packages };
}

// ── 진입점 ───────────────────────────────────────────────

/**
 * @param {string} rel 레포 기준 상대 경로 (슬래시)
 * @param {string} text 파일 내용
 * @param {Set<string>} fileSet 레포의 전체 대상 파일 경로 (import 해석용)
 * @param {{aliases: {pattern: string, targets: string[]}[]}} [context] buildResolveContext 결과
 */
export function extractFacts(rel, text, fileSet, context = { aliases: [] }) {
    const lineCount = text === '' ? 0 : text.split(/\r?\n/).length - (/\r?\n$/.test(text) ? 1 : 0);
    const ext = path.posix.extname(rel).toLowerCase();

    let parts = null;
    if (JS_EXT.includes(ext)) parts = extractJs(rel, text, fileSet, context);
    else if (ext === '.vue') parts = extractVue(rel, text, fileSet, context);
    else if (ext === '.rs') parts = extractRust(rel, text, fileSet);

    if (!parts) return { lines: lineCount, symbols: [], imports: [], packages: [] };
    return {
        lines: lineCount,
        symbols: parts.symbols.slice(0, MAX_SYMBOLS),
        imports: [...parts.imports].sort(),
        packages: [...parts.packages].sort(),
    };
}
