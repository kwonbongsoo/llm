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
    // 주석이나 문자열 안의 글이 걸리면 따옴표가 엇갈려 코드 조각이 잡힙니다. 경로에 올 수 없는 글자가 있으면 버립니다.
    const code = text.replace(/^[ \t]*(?:\/\/|\*).*$/gm, ''); // 주석 줄(//, JSDoc의 *)에 적힌 import 는 빼고 봅니다
    return [...code.matchAll(JS_IMPORT_RE)].map(m => m[1] || m[2] || m[3]).filter(spec => !/[\s,…]|\$\{/.test(spec));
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
 * package.json 에서 레포 안 패키지를, Cargo.toml 과 mod 선언에서 Rust 크레이트와 모듈 관계를 모읍니다.
 * @param {{path: string, text: string}[]} files
 * @returns {{ aliases: {dir: string, pattern: string, targets: string[]}[], packages: object, rust: object }} targets는 레포 기준 경로 ('*' 포함 가능)
 */
export function buildResolveContext(files) {
    return { aliases: buildAliases(files), packages: buildPackageTable(files), rust: buildRustContext(files) };
}

function buildAliases(files) {
    const texts = new Map(files.filter(f => /\.json$/i.test(f.path)).map(f => [f.path, f.text]));
    const parsed = new Map();
    const load = (file) => {
        if (!parsed.has(file)) {
            let config = null;
            try { config = parseJsonc(texts.get(file)); } catch { /* 해석할 수 없는 설정은 건너뜀 */ }
            parsed.set(file, config);
        }
        return parsed.get(file);
    };
    // 이 설정에 적용되는 paths 와 baseUrl 을 extends 를 따라가며 찾습니다. 자식에 적힌 것이 우선입니다.
    const effective = (file, seen = new Set()) => {
        const config = texts.has(file) && !seen.has(file) ? load(file) : null;
        if (!config) return {};
        seen.add(file);
        const dir = path.posix.dirname(file);
        const options = config.compilerOptions ?? {};
        const result = {};
        if (options.paths && typeof options.paths === 'object') Object.assign(result, { paths: options.paths, pathsDir: dir });
        if (typeof options.baseUrl === 'string') result.baseDir = path.posix.join(dir, options.baseUrl);
        for (const ext of [].concat(config.extends ?? [])) {
            if (result.paths && result.baseDir) break;
            if (typeof ext !== 'string' || !ext.startsWith('.')) continue; // npm 패키지의 설정은 읽지 않음
            const target = path.posix.normalize(path.posix.join(dir, ext));
            const base = effective(texts.has(target) ? target : `${target}.json`, seen);
            if (!result.paths && base.paths) Object.assign(result, { paths: base.paths, pathsDir: base.pathsDir });
            if (!result.baseDir && base.baseDir) result.baseDir = base.baseDir;
        }
        return result;
    };

    const aliases = [];
    for (const file of files) {
        if (!/(^|\/)[tj]sconfig[^/]*\.json$/i.test(file.path)) continue;
        const { paths, pathsDir, baseDir } = effective(file.path);
        if (!paths) continue;
        for (const [pattern, targets] of Object.entries(paths)) {
            if (!Array.isArray(targets)) continue;
            aliases.push({ dir: path.posix.dirname(file.path), pattern, targets: targets.map(t => path.posix.normalize(path.posix.join(baseDir ?? pathsDir, t))) });
        }
    }
    // 별칭은 그 tsconfig 가 있는 폴더 아래의 파일에만 적용합니다 (모노레포에서 앱마다 '@/*' 가 다른 곳을 가리킴).
    // extends 로 물려받은 별칭은 물려받은 쪽 tsconfig 의 폴더에도 적용됩니다.
    // 가까운(깊은) 폴더의 것부터, 그 안에서는 긴 접두어부터 맞춥니다.
    const unique = new Map();
    for (const a of aliases) if (!unique.has(`${a.dir}\0${a.pattern}`)) unique.set(`${a.dir}\0${a.pattern}`, a);
    const depth = (dir) => (dir === '.' ? 0 : dir.split('/').length);
    return [...unique.values()].sort((a, b) => depth(b.dir) - depth(a.dir) || b.pattern.length - a.pattern.length);
}

// 워크스페이스 패턴('packages/*', 'apps/**')을 폴더 경로에 맞는 정규식으로
function workspaceRegExp(dir, pattern) {
    const full = path.posix.normalize(path.posix.join(dir, pattern)).replace(/\/$/, '');
    const body = full.split(/(\*\*|\*)/).map(part => (part === '**' ? '.*' : part === '*' ? '[^/]+' : part.replace(/[.+^${}()|[\]\\?]/g, '\\$&'))).join('');
    return new RegExp(`^${body}$`);
}

/**
 * 레포 안의 패키지 표. 모노레포에서 다른 폴더의 패키지를 이름으로 가져다 쓰는 것(import '@scope/common')을
 * 파일로 잇는 데 씁니다.
 *   byName: 이름 → 패키지들, byDir: 폴더 → 패키지, workspaces: 워크스페이스에 속한 폴더를 가리는 정규식
 */
function buildPackageTable(files) {
    const table = { byName: new Map(), byDir: new Map(), workspaces: [] };
    for (const file of files) {
        if (/(^|\/)node_modules\//.test(file.path)) continue; // 커밋된 node_modules 는 외부 패키지
        const dir = path.posix.dirname(file.path);
        if (/(^|\/)pnpm-workspace\.yaml$/.test(file.path)) {
            for (const m of file.text.matchAll(/^\s*-\s*['"]?([^'"#\s]+)/gm)) if (!m[1].startsWith('!')) table.workspaces.push(workspaceRegExp(dir, m[1]));
            continue;
        }
        if (!/(^|\/)package\.json$/.test(file.path)) continue;
        let pkg;
        try { pkg = JSON.parse(file.text); } catch { continue; }
        if (!pkg || typeof pkg !== 'object') continue;
        const patterns = Array.isArray(pkg.workspaces) ? pkg.workspaces : Array.isArray(pkg.workspaces?.packages) ? pkg.workspaces.packages : [];
        for (const p of patterns) if (typeof p === 'string' && !p.startsWith('!')) table.workspaces.push(workspaceRegExp(dir, p));
        const entry = {
            name: typeof pkg.name === 'string' && pkg.name ? pkg.name : null,
            dir,
            entries: [pkg.source, pkg.types, pkg.module, pkg.main].filter(e => typeof e === 'string'),
            exports: pkg.exports,
            deps: Object.assign({}, ...[pkg.optionalDependencies, pkg.peerDependencies, pkg.devDependencies, pkg.dependencies].filter(d => d && typeof d === 'object')),
        };
        table.byDir.set(dir, entry);
        if (entry.name) table.byName.set(entry.name, [...(table.byName.get(entry.name) ?? []), entry]);
    }
    return table;
}

/**
 * import 'name' 이 레포 안의 패키지를 가리키면 그 패키지, 아니면 null.
 * 이름만 같은 패키지(시험용 fixture 등)로 잇지 않도록 다음만 인정합니다:
 *   자기 패키지, 가져오는 쪽 package.json 이 file:/link: 로 가리킨 폴더, 워크스페이스에 속한 패키지
 */
function localPackage(fromRel, name, table) {
    const candidates = table?.byName.get(name);
    if (!candidates) return null;
    let own = null;
    for (let dir = path.posix.dirname(fromRel); ; dir = path.posix.dirname(dir)) {
        if (table.byDir.has(dir)) { own = table.byDir.get(dir); break; }
        if (dir === '.') break;
    }
    if (own?.name === name) return own;
    const local = typeof own?.deps[name] === 'string' && own.deps[name].match(/^(?:file|link|portal):(.+)$/);
    if (local) {
        const target = table.byDir.get(path.posix.normalize(path.posix.join(own.dir, local[1])).replace(/\/$/, '') || '.');
        return target?.name === name ? target : null;
    }
    return candidates.find(c => table.workspaces.some(re => re.test(c.dir))) ?? null;
}

// 빌드 결과물을 가리키는 경로(dist/index.js)는 레포에 없으므로 src 의 같은 자리도 후보로 넣습니다.
const toSource = (p) => p.replace(/^(?:\.\/)?(?:dist|build|lib|out)\//, 'src/').replace(/\.d\.ts$/, '.ts');

const stringLeaves = (value) => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(stringLeaves) : []);

// package.json 의 exports 에서 sub('' 이면 패키지 자체)에 해당하는 경로들. 조건(import, types, default …)은 모두 후보로 봅니다.
function exportTargets(exports, sub) {
    if (exports === null || exports === undefined) return [];
    const isMap = typeof exports === 'object' && !Array.isArray(exports) && Object.keys(exports).some(k => k.startsWith('.'));
    if (!isMap) return sub ? [] : stringLeaves(exports);
    const key = sub ? `./${sub}` : '.';
    if (key in exports) return stringLeaves(exports[key]);
    for (const [pattern, value] of Object.entries(exports)) {
        const star = pattern.indexOf('*');
        const suffix = pattern.slice(star + 1);
        if (star < 0 || key.length < pattern.length - 1 || !key.startsWith(pattern.slice(0, star)) || !key.endsWith(suffix)) continue;
        const rest = key.slice(star, key.length - suffix.length);
        return stringLeaves(value).map(t => t.replace('*', rest));
    }
    return [];
}

/** 레포 안 패키지를 가리키는 import 의 후보 경로 목록 */
function packageBases(spec, name, pkg) {
    const sub = spec.slice(name.length + 1);
    const fromExports = exportTargets(pkg.exports, sub);
    const rels = sub ? [...fromExports, sub, `src/${sub}`] : [...fromExports, ...pkg.entries, 'src/index', 'index'];
    return [...new Set(rels.flatMap(r => [r, toSource(r)]))].map(r => path.posix.join(pkg.dir, r));
}

/** 별칭에 맞으면 후보 경로 목록, 안 맞으면 null */
function aliasTargets(fromRel, spec, aliases) {
    for (const { dir, pattern, targets } of aliases) {
        if (dir && dir !== '.' && !fromRel.startsWith(`${dir}/`)) continue;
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
    let localName = null;
    const fromAlias = spec.startsWith('.') ? null : aliasTargets(fromRel, spec, context.aliases);
    if (fromAlias) bases = fromAlias;
    else if (spec.startsWith('.')) bases = [path.posix.join(path.posix.dirname(fromRel), spec)];
    else if (/^[@~]{1,2}\//.test(spec)) bases = aliasBases(fromRel, spec.replace(/^[@~]{1,2}\//, ''));
    else {
        const name = packageName(spec);
        const local = localPackage(fromRel, name, context.packages);
        if (!local) return { pkg: name };
        bases = packageBases(spec, name, local);
        localName = name;
    }

    for (const base of bases) {
        const candidates = [base, ...RESOLVE_EXT.map(e => base + e), ...RESOLVE_EXT.map(e => `${base}/index${e}`)];
        // TS에서 './a.js'로 적고 실제 파일은 a.ts인 경우
        if (/\.[mc]?js$/.test(base)) candidates.push(...['.ts', '.tsx', '.mts', '.cts'].map(e => base.replace(/\.[mc]?js$/, e)));
        const hit = candidates.find(c => fileSet.has(c));
        if (hit) return { file: hit };
    }
    // 레포 안을 가리키지만 찾지 못함 (생성 파일 등). 레포 안 패키지는 의존 관계가 사라지지 않게 이름을 남깁니다.
    return localName ? { pkg: localName } : {};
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

// #[cfg(test)], #[cfg(all(feature = "x", test))] 처럼 시험에서만 켜지는 속성인지 봅니다.
// 문자열(feature = "test-util")과 not(…), any(…) 안의 test 는 시험 밖에서도 켜지므로 세지 않습니다.
function isCfgTest(attr) {
    if (!/^#\[cfg\(/.test(attr)) return false;
    let s = attr.replace(/"[^"]*"/g, '');
    for (let at; (at = s.search(/\b(?:not|any)\s*\(/)) >= 0;) {
        let end = s.indexOf('(', at);
        for (let depth = 0; end < s.length; end++) {
            if (s[end] === '(') depth++;
            else if (s[end] === ')' && --depth === 0) break;
        }
        s = s.slice(0, at) + s.slice(end + 1);
    }
    return /\btest\b/.test(s);
}

// 바로 위에 붙은 속성 줄에 시험 전용 cfg 가 있는지 봅니다.
function hasCfgTest(lines, i) {
    for (let j = i - 1; j >= 0; j--) {
        const t = lines[j].trim();
        if (!t.startsWith('#[') && !t.startsWith('//')) return false;
        if (isCfgTest(t)) return true;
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

// 주석(//, 겹칠 수 있는 /* */)을 지웁니다. 줄 수와 들여쓰기는 그대로 둡니다.
// 문자열과 문자 리터럴은 건너뛰어서, "http://…" 나 "src/**/*.rs" 를 주석으로 보지 않습니다.
function stripRustComments(text) {
    const n = text.length;
    let out = '';
    let i = 0;
    while (i < n) {
        const c = text[i];
        const d = text[i + 1];
        if (c === '/' && d === '/') {
            while (i < n && text[i] !== '\n') i++;
        } else if (c === '/' && d === '*') {
            let depth = 0;
            do {
                if (text[i] === '/' && text[i + 1] === '*') { depth++; i += 2; }
                else if (text[i] === '*' && text[i + 1] === '/') { depth--; i += 2; }
                else { if (text[i] === '\n') out += '\n'; i++; }
            } while (depth > 0 && i < n);
        } else if (c === '"') {
            const start = i++;
            while (i < n && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
            out += text.slice(start, ++i);
        } else if (c === 'r' && (d === '"' || d === '#') && (!/\w/.test(text[i - 1] ?? '') || (/[bc]/.test(text[i - 1]) && !/\w/.test(text[i - 2] ?? '')))) {
            const open = /^r(#*)"/.exec(text.slice(i, i + 40)); // r"…", r#"…"#, br"…", cr"…"
            if (!open) { out += c; i++; continue; }
            const close = `"${open[1]}`;
            const end = text.indexOf(close, i + open[0].length);
            const stop = end < 0 ? n : end + close.length;
            out += text.slice(i, stop);
            i = stop;
        } else if (c === "'") {
            // 문자 리터럴 '"', '\'' 만 통째로 넘깁니다. 그 밖의 ' 는 수명('a)입니다.
            const len = d === '\\' ? (text[i + 3] === "'" ? 4 : 1) : (text[i + 2] === "'" ? 3 : 1);
            out += text.slice(i, i + len);
            i += len;
        } else {
            out += c;
            i++;
        }
    }
    return out;
}

// Cargo.toml 에서 [package] 와 [lib] 의 name, path, [[bin]] 등의 path, 그리고 의존성 표를 읽습니다.
// 의존성은 use 에 쓰는 이름('-' 를 '_' 로) → { path, workspace } 입니다.
//   deps: [dependencies] 계열, wsDeps: [workspace.dependencies], patches: [patch.*]
function parseCargo(text) {
    const out = { package: {}, lib: {}, targets: [], deps: new Map(), wsDeps: new Map(), patches: new Map() };
    let section = '';
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const sec = line.match(/^\[+([^\]]+)\]/);
        if (sec) { section = sec[1].trim(); continue; }
        if (section === 'package' || section === 'lib') {
            const kv = line.match(/^(name|path)\s*=\s*["']([^"']*)["']/);
            if (kv) out[section][kv[1]] = kv[2];
            continue;
        }
        if (['bin', 'example', 'test', 'bench'].includes(section)) {
            const kv = line.match(/^path\s*=\s*["']([^"']*)["']/);
            if (kv) out.targets.push(kv[1]);
            continue;
        }
        // [dependencies] 의 foo = { path = ".." }, foo.workspace = true, foo.path = ".."  /  [dependencies.foo] 의 path = ".."
        const table = section.match(/^(?:(workspace\.)?(?:target\..+\.)?(?:dev-|build-)?dependencies|(patch)\.(?:"[^"]*"|[\w-]+))(?:\.(.+))?$/);
        const kv = table && line.match(/^([\w-]+)(?:\.(workspace|path))?\s*=\s*(.*)$/);
        if (!kv) continue;
        const deps = table[2] ? out.patches : table[1] ? out.wsDeps : out.deps;
        const name = (table[3] ?? kv[1]).replace(/["']/g, '').replace(/-/g, '_');
        const value = table[3] ? `${kv[1]} = ${kv[3]}` : (kv[2] ? `${kv[2]} = ${kv[3]}` : kv[3]);
        const dep = deps.get(name) ?? {};
        const depPath = value.match(/\bpath\s*=\s*["']([^"']+)["']/);
        if (depPath) dep.path = depPath[1];
        if (/\bworkspace\s*=\s*true/.test(value)) dep.workspace = true;
        deps.set(name, dep);
    }
    return out;
}

const EMPTY_RUST = { cargo: new Map(), roots: new Set(), pathMods: new Set(), parents: new Map() };

/**
 * Rust 의 use 를 파일로 잇는 데 필요한 표를 만듭니다.
 *   cargo   : Cargo.toml 이 있는 폴더 → { name: use 에 쓰는 이름, root: lib 루트 파일, deps, wsDeps }
 *             name 은 [lib] name, 없으면 [package] name 의 '-' 를 '_' 로 바꾼 것입니다.
 *   roots   : Cargo.toml 에 path 로 적힌 루트 파일들 ([lib] path, [[bin]] path 등)
 *   pathMods: #[path = "…"] 로 불러온 파일들 (mod.rs 처럼 하위 모듈을 같은 폴더에서 찾습니다)
 *   parents : 모듈 파일 → 그 모듈을 mod 로 선언한 파일 (super:: 와 크레이트 루트를 찾는 데 씁니다)
 * @param {{path: string, text: string}[]} files
 */
function buildRustContext(files) {
    const fileSet = new Set(files.map(f => f.path));
    const rust = { cargo: new Map(), roots: new Set(), pathMods: new Set(), parents: new Map() };
    for (const file of files) {
        if (!/(^|\/)Cargo\.toml$/.test(file.path)) continue;
        const cargo = parseCargo(file.text);
        const dir = path.posix.dirname(file.path);
        const rootRel = path.posix.normalize(path.posix.join(dir, cargo.lib.path ?? 'src/lib.rs'));
        const root = fileSet.has(rootRel) ? rootRel : null; // lib 가 없는 크레이트는 use 할 수 없음
        for (const target of [rootRel, ...cargo.targets.map(t => path.posix.normalize(path.posix.join(dir, t)))]) {
            if (fileSet.has(target)) rust.roots.add(target);
        }
        rust.cargo.set(dir, { name: cargo.lib.name ?? cargo.package.name?.replace(/-/g, '_') ?? null, root, deps: cargo.deps, wsDeps: cargo.wsDeps, patches: cargo.patches });
    }
    const sources = files.filter(f => f.path.endsWith('.rs')).map(f => ({ path: f.path, code: stripRustComments(f.text) }));
    // #[path] 로 불러온 파일을 먼저 모읍니다. 그래야 그 파일의 하위 모듈을 맞는 폴더에서 찾습니다.
    for (const { path: rel, code } of sources) {
        for (const child of rustChildModules(rel, code, fileSet, rust)) if (child.viaPath) rust.pathMods.add(child.file);
    }
    // 같은 파일을 여러 곳에서 선언하면 #[path] 없는 일반 mod 선언을 부모로 삼습니다.
    // (build.rs 나 benches/ 가 #[path] 로 src 의 파일을 끌어다 쓰는 경우)
    const viaPath = new Set();
    for (const { path: rel, code } of sources) {
        for (const child of rustChildModules(rel, code, fileSet, rust)) {
            if (child.file === rel) continue;
            if (rust.parents.has(child.file) && !(viaPath.has(child.file) && !child.viaPath)) continue;
            rust.parents.set(child.file, rel);
            if (child.viaPath) viaPath.add(child.file); else viaPath.delete(child.file);
        }
    }
    return rust;
}

function nearestCargoDir(rel, cargo) {
    for (let dir = path.posix.dirname(rel); ; dir = path.posix.dirname(dir)) {
        if (cargo.has(dir)) return dir;
        if (dir === '.') return null;
    }
}

// 크레이트 루트 파일인지. 이름이 아니라 Cargo.toml 기준 자리로 판단합니다
// (src/commands/build.rs 는 build 라는 모듈이지 빌드 스크립트가 아닙니다):
//   Cargo.toml 에 path 로 적힌 파일, <크레이트>/build.rs, <크레이트>/src/lib.rs, <크레이트>/src/main.rs,
//   <크레이트>/{src/bin,tests,examples,benches}/ 바로 아래의 x.rs 와 x/main.rs (각자가 크레이트)
function isRustRoot(rel, rust) {
    if (rust.roots.has(rel)) return true;
    const m = rel.match(/^(?:(.*)\/)?(?:build\.rs|src\/(?:lib|main)\.rs|(?:src\/bin|tests|examples|benches)\/(?:[^/]+\.rs|[^/]+\/main\.rs))$/);
    if (m) return rust.cargo.has(m[1] ?? '.');
    // Cargo.toml 이 수집되지 않은 레포에서는 이름으로 추정합니다.
    return rust.cargo.size === 0 && /(^|\/)(lib|main)\.rs$/.test(rel);
}

// 이 파일의 하위 모듈이 놓이는 폴더 (= self::)
function rustModDir(rel, rust) {
    const dir = path.posix.dirname(rel);
    const sameDir = path.posix.basename(rel) === 'mod.rs' || rust.pathMods.has(rel) || isRustRoot(rel, rust);
    return sameDir ? dir : `${dir}/${path.posix.basename(rel, '.rs')}`;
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

const RS_MOD_RE = /^[ \t]*((?:#\[[^\]]*\]\s*)*)(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/gm;

// mod foo;  → 하위 모듈 파일.  #[path = "x.rs"] mod foo;  → 선언한 파일의 폴더 기준 x.rs
function rustChildModules(rel, code, fileSet, rust) {
    const children = [];
    const modDir = rustModDir(rel, rust);
    for (const m of code.matchAll(RS_MOD_RE)) {
        const attr = m[1].match(/#\[path\s*=\s*"([^"]+)"\]/);
        const file = attr
            ? [path.posix.normalize(path.posix.join(path.posix.dirname(rel), attr[1]))].find(f => fileSet.has(f))
            : rustModuleFile(modDir, [m[2]], fileSet);
        if (file) children.push({ file, viaPath: !!attr });
    }
    return children;
}

// mod 선언 표에 없는 파일의 부모를 폴더 구조로 추정합니다.
function guessRustParent(rel, fileSet, rust) {
    if (isRustRoot(rel, rust)) return null;
    const dir = path.posix.dirname(rustModDir(rel, rust)); // 부모 모듈의 하위 모듈이 놓이는 폴더
    const libRoot = [...rust.roots].find(r => path.posix.dirname(r) === dir);
    return [`${dir}.rs`, `${dir}/mod.rs`, libRoot, `${dir}/lib.rs`, `${dir}/main.rs`].find(f => f && fileSet.has(f)) ?? null;
}

const rustParent = (rel, fileSet, rust) => rust.parents.get(rel) ?? guessRustParent(rel, fileSet, rust);

// crate:: 가 가리키는 루트 파일. mod 선언을 거슬러 올라가서 찾으므로, lib.rs 와 main.rs 가 함께 있어도
// main.rs 가 선언한 모듈은 main.rs 로, src/bin/*.rs 나 tests/*.rs 는 자기 자신으로 갑니다.
function rustCrateRoot(rel, fileSet, rust) {
    const seen = new Set();
    let cur = rel;
    while (cur && !isRustRoot(cur, rust) && !seen.has(cur)) {
        seen.add(cur);
        cur = rustParent(cur, fileSet, rust);
    }
    if (cur && isRustRoot(cur, rust)) return cur;
    // mod 선언으로 못 찾은 파일(파일 안 모듈 mod a { mod b; }, 매크로로 선언한 모듈)은
    // 가장 가까운 Cargo.toml 의 src/ 아래에 있으면 그 크레이트의 루트로 봅니다.
    const dir = nearestCargoDir(rel, rust.cargo);
    if (dir === null) return null;
    const src = path.posix.join(dir, 'src');
    if (!rel.startsWith(`${src}/`)) return null;
    return [rust.cargo.get(dir).root, `${src}/lib.rs`, `${src}/main.rs`].find(f => f && fileSet.has(f)) ?? null;
}

// use foo::… 의 foo 가 레포 안의 크레이트인지: 이 파일이 속한 Cargo.toml 이 path 로 의존하는 크레이트,
// 또는 자기 패키지의 lib (main.rs, tests/ 가 쓰는 경우)만 인정합니다. 이름만 같은 다른 크레이트로는 잇지 않습니다.
function rustDepCrate(rel, head, rust) {
    const dir = nearestCargoDir(rel, rust.cargo);
    if (dir === null) return null;
    const own = rust.cargo.get(dir);
    if (own.name === head) return own.root ? own : null;
    for (const [key, declared] of own.deps) {
        let dep = declared;
        let base = dir;
        if (dep.workspace && !dep.path) {
            // foo.workspace = true → 워크스페이스 루트의 [workspace.dependencies] 에 적힌 path
            base = null;
            for (let d = dir; ; d = path.posix.dirname(d)) {
                if (rust.cargo.get(d)?.wsDeps.has(key)) { base = d; dep = rust.cargo.get(d).wsDeps.get(key); break; }
                if (d === '.') break;
            }
        }
        if (base === null || !dep.path) {
            // foo = "0.1" 이지만 워크스페이스 루트의 [patch.*] 가 레포 안의 path 로 바꿔 둔 경우
            base = null;
            for (let d = dir; ; d = path.posix.dirname(d)) {
                if (rust.cargo.get(d)?.patches.get(key)?.path) { base = d; dep = rust.cargo.get(d).patches.get(key); break; }
                if (d === '.') break;
            }
            if (base === null) continue;
        }
        const target = rust.cargo.get(path.posix.normalize(path.posix.join(base, dep.path)).replace(/\/$/, '') || '.');
        if (target?.root && (key === head || target.name === head)) return target;
    }
    return null;
}

const USE_TREE_MAX_DEPTH = 32;

// use a::{b, c::{d, e}, self} → [[a,b], [a,c,d], [a,c,e], [a]]   ('as 별칭'과 '*'는 뗍니다)
function expandUseTree(tree) {
    const out = [];
    const split = (s) => s.split('::').map(x => x.trim()).filter(Boolean);
    const walk = (prefix, s, level) => {
        if (level > USE_TREE_MAX_DEPTH) return; // 생성된 파일의 끝없는 중첩
        const open = s.indexOf('{');
        if (open < 0) {
            const segs = split(s.trim().replace(/\s+as\s+\S+$/, '')).filter(x => x !== '*');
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
                if (part.trim()) walk(head, part, level + 1);
            }
        }
    };
    walk([], tree, 0);
    return out.filter(p => p.length > 0);
}

const RUST_STD_CRATES = new Set(['std', 'core', 'alloc', 'Self']);
// use 문에 올 수 있는 글자만 받습니다 (한글 같은 유니코드 식별자 포함). 그래야 문자열 속의 "use …" 가 뒤의 코드를 삼키지 않습니다.
const RS_USE_RE = /^([ \t]*)(?:pub(?:\([^)]*\))?\s+)?use\s+([\p{L}\p{N}_:{},*\s#]+);/gmu;

function extractRust(rel, text, fileSet, context) {
    const rust = context.rust ?? EMPTY_RUST;
    const symbols = rustSymbols(text.split(/\r?\n/));
    const code = stripRustComments(text);
    const imports = new Set();
    const packages = new Set();
    const add = (file) => { if (file && file !== rel) imports.add(file); };

    for (const child of rustChildModules(rel, code, fileSet, rust)) add(child.file);

    // 이 파일에서 선언한 이름으로 시작하는 use (use foo::Bar, use Kind::*) 는 외부 크레이트가 아닙니다.
    const localNames = new Set(symbols.filter(s => ['mod', 'enum', 'struct', 'trait', 'type', 'union'].includes(s.kind)).map(s => s.name));

    for (const m of code.matchAll(RS_USE_RE)) {
        const indent = m[1].length;
        for (const [head, ...rest] of expandUseTree(m[2])) {
            if (head === 'crate') {
                // use crate::a::b → 크레이트 안의 파일, 파일로 안 풀리면 루트 파일에 있는 아이템
                const root = rustCrateRoot(rel, fileSet, rust);
                if (root) add(rustModuleFile(rustModDir(root, rust), rest, fileSet) ?? root);
            } else if (head === 'self' || head === 'super') {
                // 들여쓴 use 는 mod tests { … } 같은 파일 안 모듈의 것이라 super 가 이 파일 자신입니다. 건너뜁니다.
                if (indent > 0) continue;
                let file = rel;
                let segs = head === 'self' ? rest : [head, ...rest];
                while (file && segs[0] === 'super') {
                    file = rustParent(file, fileSet, rust); // 크레이트 루트 위로는 못 올라감
                    segs = segs.slice(1);
                }
                if (file) add(rustModuleFile(rustModDir(file, rust), segs, fileSet) ?? file);
            } else if (localNames.has(head)) {
                add(rustModuleFile(rustModDir(rel, rust), [head, ...rest], fileSet));
            } else {
                // 레포 안의 다른 크레이트. 파일로 안 풀리면 lib 루트가 다시 내보낸 아이템
                const crate = rustDepCrate(rel, head, rust);
                if (crate) add(rustModuleFile(path.posix.dirname(crate.root), rest, fileSet) ?? crate.root);
                // 대문자로 시작하면 크레이트가 아니라 타입입니다 (use Kind::*)
                else if (!RUST_STD_CRATES.has(head) && !/^\p{Lu}/u.test(head)) packages.add(head);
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
 * @param {{aliases: {pattern: string, targets: string[]}[], packages?: Map<string, object>, rust?: object}} [context] buildResolveContext 결과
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
