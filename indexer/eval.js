// 정답을 아는 질문으로 search_index의 순위를 평가합니다.
// 가중치(mcp/score.js)나 요약 프롬프트를 바꾼 뒤 검색이 나아졌는지 나빠졌는지 확인하는 용도입니다.
//
// 질문 파일: { "cases": [{ repo, group, query, answers }] }
//   repo    인덱싱한 레포 경로. 상대 경로는 이 프로젝트 기준
//   group   tuned(순위를 조정할 때 본 질문) / held-out(조정에 쓰지 않은 질문). 조정은 tuned만 보고 합니다.
//   answers 경로에 이 문자열 중 하나가 들어 있으면 정답
import fs from 'fs';
import path from 'path';
import { PROJECT_ROOT } from '../config/env.js';
import { rankIndex, TEST_FILE } from '../mcp/code-index.js';
import * as store from './store.js';

const DEFAULT_CASES = path.join(PROJECT_ROOT, 'eval', 'search-cases.json');
const BASELINE = path.join(PROJECT_ROOT, 'data', 'eval-baseline.json');
const DEPTH = 10; // 이 순위까지 봅니다

/** 정답이 몇 번째인지. 폴더와 테스트 파일은 정답으로 치지 않습니다. 없으면 0. */
export function rankOfAnswer(results, answers) {
    return results.findIndex(e => e.type === 'file' && !TEST_FILE.test(e.path) && answers.some(a => e.path.includes(a))) + 1;
}

export function summarizeRanks(ranks) {
    return {
        n: ranks.length,
        top1: ranks.filter(r => r === 1).length,
        top3: ranks.filter(r => r > 0 && r <= 3).length,
        mrr: ranks.length ? ranks.reduce((s, r) => s + (r ? 1 / r : 0), 0) / ranks.length : 0,
    };
}

const label = (rank) => (rank ? `${rank}위` : `${DEPTH}위 밖`);

export function runEval(casesFile = DEFAULT_CASES, { verbose = false, save = false } = {}) {
    const { cases } = JSON.parse(fs.readFileSync(casesFile, 'utf-8'));
    let baseline = {};
    try { baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf-8')); } catch { /* 저장한 기준 없음 */ }

    const lists = new Map();
    const groups = new Map();
    const current = {};
    const lines = [];
    const changes = [];

    for (const { repo, group, query, answers } of cases) {
        const root = path.resolve(PROJECT_ROOT, repo);
        if (!lists.has(root)) {
            const list = store.readSearchList(root);
            lists.set(root, list);
            if (list.length === 0) console.log(`건너뜀: 인덱스가 없는 레포 ${root}`);
        }
        const list = lists.get(root);
        if (list.length === 0) continue;
        if (!answers.some(a => list.some(e => e.path.includes(a)))) console.log(`주의: 정답 파일이 인덱스에 없습니다 (${query})`);

        const results = rankIndex(list, query, DEPTH);
        const rank = rankOfAnswer(results, answers);
        const key = `${repo}|${query}`;
        current[key] = rank;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(rank);

        if (verbose || rank !== 1) lines.push(`${label(rank)}  ${query}${rank === 1 ? '' : `  (1위: ${results[0]?.path ?? '없음'})`}`);
        if (key in baseline && baseline[key] !== rank) {
            const better = rank && (!baseline[key] || rank < baseline[key]);
            changes.push(`${better ? '좋아짐' : '나빠짐'}  ${query}: ${label(baseline[key])} → ${label(rank)}`);
        }
    }

    if (lines.length) console.log(`${lines.join('\n')}\n`);
    for (const [group, ranks] of groups) {
        const s = summarizeRanks(ranks);
        console.log(`[${group}] ${s.n}개: 1위 ${s.top1}, 3위 안 ${s.top3}, MRR ${s.mrr.toFixed(3)}`);
    }
    if (Object.keys(baseline).length) console.log(`\n저장한 기준과 비교: ${changes.length ? `\n${changes.join('\n')}` : '달라진 순위 없음'}`);
    if (save) {
        fs.mkdirSync(path.dirname(BASELINE), { recursive: true });
        fs.writeFileSync(BASELINE, `${JSON.stringify({ ...baseline, ...current }, null, 2)}\n`, 'utf-8');
        console.log(`\n비교 기준으로 저장: ${BASELINE}`);
    }
}
