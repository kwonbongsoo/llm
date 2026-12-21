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
 * 레포의 tsconfig*.json / jsconfig*.json 에서 compilerOptions.paths 를,
 * Cargo.toml 에서 크레이트 이름과 소스 폴더를 모읍니다.
 * @param {{path: string, text: string}[]} files
 * @returns {{ aliases: {pattern: string, targets: string[]}[], crates: Map<string, {src: string, root: string}> }} targets는 레포 기준 경로 ('*' 포함 가능)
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
    return { aliases: [...unique.values()].sort((a, b) => b.pattern.length - a.pattern.length), crates: buildCrateTable(files) };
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

// 바로 위에 붙은 속성 줄에 #[cfg(test)] 가 있는지 봅니다.
function hasCfgTest(lines, i) {
    for (let j = i - 1; j >= 0; j--) {
        const t = lines[j].trim();
        if (!t.startsWith('#[') && !t.startsWith('//')) return false;
        if (/^#\[cfg\(.*\btest\b/.test(t) && !/not\(\s*test\s*\)/.test(t)) return true;
    }
    return false;
}

// 들여쓰기 4칸 이하만 잡아서, impl 블록 안의 메서드까지만 포함합니다.
// #[cfg(test)] mod tests { … } 는 모듈 이름만 남기고 안의 시험 함수는 넣지 않습니다.
// (시험 이름이 선언 목록의 상한을 채워서 실제 선언이 밀려나는 것을 막기 위해서입니다)
function rustSymbols(lines) {
    const symbols = [];
    let inTestMod = false;
    lines.forEach((line, i) => {
        if (inTestMod) {
            if (line.startsWith('}')) inTestMod = false; // 들여쓰기 없는 닫는 중괄호 = 모듈의 끝
            return;
        }
        let m = line.match(RS_ITEM_RE);
        if (m && m[1].length <= 4) {
            symbols.push({ name: m[3], kind: m[2], line: i + 1 });
            if (m[2] === 'mod' && m[1].length === 0 && /\{\s*$/.test(line) && hasCfgTest(lines, i)) inTestMod = true;
            return;
        }
        m = line.match(RS_IMPL_RE);
        if (m && m[1].length === 0) return symbols.push({ name: `impl ${m[2].replace(/\s+/g, ' ')}`, kind: 'impl', line: i + 1 });
        m = line.match(RS_MACRO_RE);
        if (m && m[1].length === 0) symbols.push({ name: m[2], kind: 'macro', line: i + 1 });
    });
    return symbols;
}

// Cargo.toml 에서 [package] 와 [lib] 의 name, path 만 읽습니다.
function parseCargo(text) {
    const out = {};
    let section = '';
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        const sec = line.match(/^\[([^\]]+)\]/);
        if (sec) { section = sec[1].trim(); continue; }
        if (section !== 'package' && section !== 'lib') continue;
        const kv = line.match(/^(name|path)\s*=\s*["']([^"']*)["']/);
        if (kv) out[`${section}.${kv[1]}`] = kv[2];
    }
    return out;
}

/**
 * 레포 안의 크레이트 표: use 에 쓰는 이름 → { src: 소스 폴더, root: lib.rs }
 * 이름은 [lib] name, 없으면 [package] name 의 '-' 를 '_' 로 바꾼 것입니다.
 * @param {{path: string, text: string}[]} files
 */
function buildCrateTable(files) {
    const fileSet = new Set(files.map(f => f.path));
    const crates = new Map();
    for (const file of files) {
        if (!/(^|\/)Cargo\.toml$/.test(file.path)) continue;
        const cargo = parseCargo(file.text);
        const name = cargo['lib.name'] ?? cargo['package.name']?.replace(/-/g, '_');
        if (!name || crates.has(name)) continue;
        const root = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), cargo['lib.path'] ?? 'src/lib.rs'));
        if (fileSet.has(root)) crates.set(name, { src: path.posix.dirname(root), root }); // lib 가 없는 크레이트는 use 할 수 없음
    }
    return crates;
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

// 하위 모듈이 dir 폴더에 놓이는 모듈 자신의 파일: dir.rs, dir/mod.rs, 크레이트 루트면 lib.rs 또는 main.rs
function rustOwnerFile(dir, srcDir, fileSet) {
    const candidates = dir === srcDir ? [`${dir}/lib.rs`, `${dir}/main.rs`] : [`${dir}.rs`, `${dir}/mod.rs`];
    return candidates.find(c => fileSet.has(c)) ?? null;
}

// use a::{b, c::{d, e}, self} → [[a,b], [a,c,d], [a,c,e], [a]]   ('as 별칭'과 '*'는 뗍니다)
function expandUseTree(tree) {
    const out = [];
    const split = (s) => s.split('::').map(x => x.trim()).filter(Boolean);
    const walk = (prefix, s) => {
        const open = s.indexOf('{');
        if (open < 0) {
            const segs = split(s.trim().replace(/\s+as\s+\w+$/, '')).filter(x => x !== '*');
            if (prefix.length && segs.length === 1 && segs[0] === 'self') segs.pop();
            out.push([...prefix, ...segs]);
            return;
        }
        const head = [...prefix, ...split(s.slice(0, open))];
        const close = s.lastIndexOf('}');
        const inner = s.slice(open + 1, close < 0 ? s.length : close);
        let depth = 0;
        let start = 0;
        for (let i = 0; i <= inner.length; i++) {
            const c = inner[i];
            if (c === '{') depth++;
            else if (c === '}') depth--;
            else if (i === inner.length || (c === ',' && depth === 0)) {
                const part = inner.slice(start, i);
                start = i + 1;
                if (part.trim()) walk(head, part);
            }
        }
    };
    walk([], tree);
    return out.filter(p => p.length > 0);
}

const RUST_STD_CRATES = new Set(['std', 'core', 'alloc', 'Self']);
const RS_USE_RE = /^([ \t]*)(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/gm;

function extractRust(rel, text, fileSet, context) {
    const lines = text.split(/\r?\n/);
    const symbols = rustSymbols(lines);
    const imports = new Set();
    const packages = new Set();
    const crates = context.crates ?? new Map();
    const add = (file) => { if (file && file !== rel) imports.add(file); };

    // 통합 시험(tests/), 예제 등 src 밖의 파일은 각자가 크레이트 루트라서 crate:: 를 src 로 잇지 않습니다.
    const cargoSrc = crateSrcDir(rel, fileSet);
    const srcDir = cargoSrc && rel.startsWith(`${cargoSrc}/`) ? cargoSrc : null;

    // modDir: 이 파일의 하위 모듈이 놓이는 폴더 (= self::)
    const stem = path.posix.basename(rel, '.rs');
    const modDir = ['mod', 'lib', 'main'].includes(stem) ? path.posix.dirname(rel) : `${path.posix.dirname(rel)}/${stem}`;

    // mod foo;  → 이 파일의 하위 모듈 파일
    for (const m of text.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/gm)) {
        add(rustModuleFile(modDir, [m[1]], fileSet));
    }

    // 이 파일에서 선언한 이름으로 시작하는 use (use foo::Bar, use Kind::*) 는 외부 크레이트가 아닙니다.
    const localNames = new Set(symbols.filter(s => ['mod', 'enum', 'struct', 'trait', 'type', 'union'].includes(s.kind)).map(s => s.name));

    for (const m of text.matchAll(RS_USE_RE)) {
        const indent = m[1].length;
        const tree = m[2].replace(/\/\/.*$/gm, ''); // 여러 줄 묶음 안의 주석
        if (!/^[\w:{},*\s#]+$/.test(tree)) continue;

        for (const [head, ...rest] of expandUseTree(tree)) {
            if (head === 'crate') {
                // use crate::a::b → 크레이트 안의 파일, 파일로 안 풀리면 루트(lib.rs)에 있는 아이템
                if (srcDir) add(rustModuleFile(srcDir, rest, fileSet) ?? rustOwnerFile(srcDir, srcDir, fileSet));
            } else if (head === 'self' || head === 'super') {
                // 들여쓴 use 는 mod tests { … } 같은 파일 안 모듈의 것이라 super 가 이 파일 자신입니다. 건너뜁니다.
                if (indent > 0) continue;
                let dir = modDir;
                let segs = rest;
                let valid = true;
                if (head === 'super') {
                    for (segs = [head, ...rest]; segs[0] === 'super'; segs = segs.slice(1)) {
                        if (dir === srcDir || dir === '.') { valid = false; break; } // 크레이트 루트 위로는 못 올라감
                        dir = path.posix.dirname(dir);
                    }
                }
                if (valid) add(rustModuleFile(dir, segs, fileSet) ?? rustOwnerFile(dir, srcDir, fileSet));
            } else if (crates.has(head)) {
                // 워크스페이스의 다른 크레이트. 파일로 안 풀리면 lib.rs 가 다시 내보낸 아이템
                const crate = crates.get(head);
                add(rustModuleFile(crate.src, rest, fileSet) ?? crate.root);
            } else if (localNames.has(head)) {
                add(rustModuleFile(modDir, [head, ...rest], fileSet));
            } else if (!RUST_STD_CRATES.has(head) && !/^[A-Z]/.test(head)) {
                // 대문자로 시작하면 크레이트가 아니라 타입입니다 (use Kind::*)
                packages.add(head);
            }
        }
    }

    return { symbols, imports, packages };
}

// ── 진입점 ───────────────────────────────────────────────

/**
 * @param {string} rel 레포 기준 상대 경로 (슬래시)
 * @param {string} text 파일 내용
 * @param {Set<string>} fileSet 레포의 전체 대상 파일 경로 (import 해석용)
 * @param {{aliases: {pattern: string, targets: string[]}[], crates?: Map<string, {src: string, root: string}>}} [context] buildResolveContext 결과
 */
export function extractFacts(rel, text, fileSet, context = { aliases: [] }) {
    const lineCount = text === '' ? 0 : text.split(/\r?\n/).length - (/\r?\n$/.test(text) ? 1 : 0);
    const ext = path.posix.extname(rel).toLowerCase();

    let parts = null;
    if (JS_EXT.includes(ext)) parts = extractJs(rel, text, fileSet, context);
    else if (ext === '.vue') parts = extractVue(rel, text, fileSet, context);
    else if (ext === '.rs') parts = extractRust(rel, text, fileSet, context);

    if (!parts) return { lines: lineCount, symbols: [], imports: [], packages: [] };
    return {
        lines: lineCount,
        symbols: parts.symbols.slice(0, MAX_SYMBOLS),
        imports: [...parts.imports].sort(),
        packages: [...parts.packages].sort(),
    };
}
