import test from 'node:test';
import assert from 'node:assert/strict';
import { rankIndex } from '../mcp/code-index.js';
import { rankOfAnswer, summarizeRanks } from '../indexer/eval.js';

const entry = (path, extra = {}) => ({ path, type: 'file', role: '', keywords: [], symbols: [], imports: [], ...extra });
const paths = (list, q) => rankIndex(list, q).map(e => e.path);

test('한 단어만 반복하는 파일보다 검색어를 고르게 맞힌 파일이 위', () => {
    const list = [
        entry('src/a.ts', { symbols: ['CartItem', 'CartList', 'CartRow', 'CartId'] }),
        entry('src/b.ts', { keywords: ['cart', 'validation'] }),
    ];
    assert.equal(paths(list, 'cart validation')[0], 'src/b.ts');
});

test('띄어쓰기가 달라도 붙은 말을 찾음', () => {
    const list = [entry('a.ts', { keywords: ['세션', '저장'] }), entry('b.ts', { keywords: ['세션저장'] })];
    assert.equal(paths(list, '세션 저장')[0], 'b.ts');
});

test('테스트 파일과 타입 정의는 구현 파일보다 아래', () => {
    const kw = { keywords: ['로그인'] };
    assert.deepEqual(paths([entry('login.test.ts', kw), entry('types/login.ts', kw), entry('login.ts', kw)], '로그인'),
        ['login.ts', 'types/login.ts', 'login.test.ts']);
});

test('Rust의 tests.rs는 테스트 파일로 봄', () => {
    const kw = { keywords: ['이어받기'] };
    assert.deepEqual(paths([entry('src/download/tests.rs', kw), entry('src/download.rs', kw), entry('src/contests.rs', kw)], '이어받기'),
        ['src/contests.rs', 'src/download.rs', 'src/download/tests.rs']);
});

test('맞는 것이 없으면 빈 목록', () => assert.deepEqual(paths([entry('a.ts')], '없는말'), []));

test('평가: 폴더와 테스트 파일은 정답으로 치지 않음', () => {
    const results = [{ path: 'src/auth', type: 'dir' }, entry('src/auth.test.ts'), entry('src/auth.ts')];
    assert.equal(rankOfAnswer(results, ['auth']), 3);
    assert.equal(rankOfAnswer(results, ['none']), 0);
    assert.deepEqual(summarizeRanks([1, 2, 0]), { n: 3, top1: 1, top3: 2, mrr: 0.5 });
});
