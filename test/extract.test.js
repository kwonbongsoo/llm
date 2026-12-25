import test from 'node:test';
import assert from 'node:assert/strict';
import { extractFacts, buildResolveContext } from '../indexer/extract.js';
import { globToRegExp } from '../indexer/collect.js';

function factsOf(files, rel) {
    const list = Object.entries(files).map(([path, text]) => ({ path, text }));
    return extractFacts(rel, files[rel], new Set(Object.keys(files)), buildResolveContext(list));
}

test('JS 선언의 종류와 줄 번호', () => {
    const { symbols, lines } = factsOf({ 'a.js': 'export function one() {}\nclass Two {}\n\nexport const three = async (x) => x;\nconst four = 4;\n' }, 'a.js');
    assert.deepEqual(symbols, [
        { name: 'one', kind: 'function', line: 1 },
        { name: 'Two', kind: 'class', line: 2 },
        { name: 'three', kind: 'function', line: 4 },
        { name: 'four', kind: 'variable', line: 5 },
    ]);
    assert.ok(lines >= 5);
});

test('상대 경로와 외부 패키지를 나누고, 주석 속 import는 무시', () => {
    const f = factsOf({
        'src/a.ts': "import { b } from './b';\nimport express from 'express';\n// import x from './c';\n",
        'src/b.ts': '', 'src/c.ts': '',
    }, 'src/a.ts');
    assert.deepEqual(f.imports, ['src/b.ts']);
    assert.deepEqual(f.packages, ['express']);
});

test('같은 별칭도 앱마다 자기 tsconfig로 연결', () => {
    const tsconfig = '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } } // 주석';
    const files = {
        'app1/tsconfig.json': tsconfig, 'app1/src/x.ts': "import '@/util';", 'app1/src/util.ts': '',
        'app2/tsconfig.json': tsconfig, 'app2/src/x.ts': "import '@/util';", 'app2/src/util.ts': '',
    };
    assert.deepEqual(factsOf(files, 'app1/src/x.ts').imports, ['app1/src/util.ts']);
    assert.deepEqual(factsOf(files, 'app2/src/x.ts').imports, ['app2/src/util.ts']);
});

test('워크스페이스 패키지는 레포 안 파일로 연결', () => {
    const f = factsOf({
        'package.json': '{ "workspaces": ["packages/*"] }',
        'packages/common/package.json': '{ "name": "@s/common", "main": "dist/index.js" }',
        'packages/common/src/index.ts': '',
        'packages/app/package.json': '{ "name": "@s/app" }',
        'packages/app/a.ts': "import { x } from '@s/common';",
    }, 'packages/app/a.ts');
    assert.deepEqual(f.imports, ['packages/common/src/index.ts']);
    assert.deepEqual(f.packages, []);
});

test('Rust의 crate, super, 중괄호 use', () => {
    const files = {
        'Cargo.toml': '[package]\nname = "demo"\n',
        'src/main.rs': 'mod a;\nmod b;\nuse crate::{a::one, b};\nuse serde::Serialize;\nfn main() {}\n',
        'src/a.rs': 'use super::b::two;\npub fn one() {}\n',
        'src/b.rs': 'pub fn two() {}\n#[cfg(test)]\nmod tests {\n    fn hidden() {}\n}\n',
    };
    const main = factsOf(files, 'src/main.rs');
    assert.deepEqual([...main.imports].sort(), ['src/a.rs', 'src/b.rs']);
    assert.ok(main.packages.includes('serde'));
    assert.deepEqual(factsOf(files, 'src/a.rs').imports, ['src/b.rs']);
    assert.ok(!factsOf(files, 'src/b.rs').symbols.some(s => s.name === 'hidden'));
});

test('Vue 파일의 줄 번호는 파일 전체 기준', () => {
    const f = factsOf({ 'a.vue': '<template/>\n<script setup>\nfunction go() {}\n</script>\n' }, 'a.vue');
    assert.deepEqual(f.symbols, [{ name: 'go', kind: 'function', line: 3 }]);
});

test('제외 패턴', () => {
    assert.ok(globToRegExp('*.log').test('a/b/x.log'));
    assert.ok(globToRegExp('web/gen/**').test('web/gen/a/b.ts'));
    assert.ok(!globToRegExp('web/*.ts').test('web/a/b.ts'));
});
