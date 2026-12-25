// 같은 질문을 구성별로 여러 번 돌려 비용과 탐색량을 비교합니다. (Claude 사용량이 실제로 나갑니다)
//   node eval/bench.js --arms none,index --reps 3 [--questions speed,failure] [--model sonnet] [--budget 10] [--jobs 3]
//   node eval/bench.js --report <결과 폴더>     돌리지 않고 표만 다시 출력
//   --file <질문 파일>   다른 레포의 질문을 쓸 때 (기본: eval/bench-questions.json). --report 때도 같이 줍니다
//
// 구성: none(MCP 없음) / index(코드 인덱스) / serena / serena-index
// 모든 구성에서 셸, 수정, 웹 도구를 막습니다. 실행 하나의 결과는 data/bench/<시각>/ 에 저장하고, 있는 결과는 다시 돌리지 않습니다.
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { PROJECT_ROOT } from '../config/env.js';
import { analyzeSession, resolveTranscript } from '../indexer/measure.js';
import { listTrackedFiles } from '../indexer/collect.js';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i < 0 ? fallback : args[i + 1]; };
const { repo, questions } = JSON.parse(fs.readFileSync(opt('file', path.join(PROJECT_ROOT, 'eval', 'bench-questions.json')), 'utf-8'));

const INDEX_TOOLS = ['get_overview', 'search_index', 'get_dir_summary', 'get_file_summary'].map(t => `mcp__wiki__${t}`);
const SERENA_TOOLS = ['find_symbol', 'get_symbols_overview', 'find_referencing_symbols', 'search_for_pattern', 'find_file', 'list_dir', 'read_file'].map(t => `mcp__serena__${t}`);
const INDEX_SERVER = { wiki: { command: 'node', args: [path.join(PROJECT_ROOT, 'mcp', 'wiki-server.js')] } };
const SERENA_SERVER = { serena: { command: 'serena', args: ['start-mcp-server', '--context', 'claude-code', '--project', repo, '--agent-interface', 'tools', '--enable-web-dashboard', 'false'] } };
const INDEX_RULES = `이 레포에는 코드 인덱스(MCP 툴 get_overview, search_index, get_dir_summary, get_file_summary)가 있습니다.
1. 구조를 모르면 get_overview로 먼저 파악
2. search_index / get_dir_summary로 관련 파일 범위를 좁힘
3. 요약에 "파일이 바뀌었습니다" 경고가 있으면 원본을 직접 확인
4. 요약만 믿지 말고, 답하기 전에 핵심 부분은 원본 코드로 확인`;
const SERENA_RULES = '이 레포에서는 Serena(MCP 툴 find_symbol, get_symbols_overview 등)로 필요한 심볼만 읽고 참조를 찾을 수 있습니다.';
const ARMS = {
    none: { servers: {}, tools: [], rules: '' },
    index: { servers: INDEX_SERVER, tools: INDEX_TOOLS, rules: INDEX_RULES },
    serena: { servers: SERENA_SERVER, tools: SERENA_TOOLS, rules: SERENA_RULES },
    'serena-index': { servers: { ...INDEX_SERVER, ...SERENA_SERVER }, tools: [...INDEX_TOOLS, ...SERENA_TOOLS], rules: `${INDEX_RULES}\n${SERENA_RULES}` },
};
const DENY = 'Bash,PowerShell,Edit,Write,NotebookEdit,WebFetch,WebSearch';

function runOne(outDir, { arm, question, rep }) {
    const name = `${question.id}.${arm}.${rep}`;
    const out = path.join(outDir, `${name}.json`);
    if (fs.existsSync(out)) return Promise.resolve();
    const { servers, tools, rules } = ARMS[arm];
    const mcp = path.join(outDir, `mcp-${arm}.json`);
    fs.writeFileSync(mcp, JSON.stringify({ mcpServers: servers }));
    const argv = ['-p', '--output-format', 'json', '--max-turns', '60', '--max-budget-usd', opt('budget', '10'),
        '--strict-mcp-config', '--mcp-config', mcp, '--disallowedTools', DENY];
    if (opt('model')) argv.push('--model', opt('model'));
    if (tools.length) argv.push('--allowedTools', tools.join(','));
    if (rules) argv.push('--append-system-prompt', rules);

    const env = { ...process.env };
    delete env.CLAUDECODE;
    return new Promise((resolve) => {
        const child = spawn('claude', argv, { cwd: repo, env, windowsHide: true });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        child.on('error', err => { console.log(`실패 ${name}: ${err.message}`); resolve(); });
        child.on('close', () => {
            try {
                const result = JSON.parse(stdout);
                fs.writeFileSync(out, JSON.stringify(result, null, 2));
                console.log(`${name}: $${result.total_cost_usd?.toFixed(2)} ${(result.duration_ms / 60000).toFixed(1)}분 ${result.subtype}`);
            } catch {
                console.log(`실패 ${name}: ${(stderr || stdout).slice(0, 300)}`);
            }
            resolve();
        });
        child.stdin.end(question.text);
    });
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function report(outDir) {
    const names = [...new Set(listTrackedFiles(repo).map(p => path.posix.basename(p)))];
    const groups = new Map();
    for (const f of fs.readdirSync(outDir)) {
        const m = f.match(/^(.+)\.(none|index|serena|serena-index)\.(\d+)\.json$/);
        if (!m) continue;
        const r = JSON.parse(fs.readFileSync(path.join(outDir, f), 'utf-8'));
        const file = resolveTranscript(r.session_id);
        const s = file && analyzeSession(file);
        const indexCalls = s ? [...s.tools].filter(([n]) => INDEX_TOOLS.includes(n)).reduce((n, [, t]) => n + t.calls, 0) : 0;
        const answer = r.result ?? '';
        // 답이 언급한 실제 파일 이름 수. (답마다 경로를 줄여 적는 정도가 달라 파일 이름으로 셉니다)
        // 품질의 대략적인 신호일 뿐이므로 답은 직접 읽어 확인해야 합니다.
        const cited = names.filter(n => answer.includes(n)).length;
        const key = `${m[1]}|${m[2]}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ cost: r.total_cost_usd, min: r.duration_ms / 60000, files: s ? s.readFiles.size : 0, sub: s?.subagentFiles ?? 0, indexCalls, cited, ok: r.subtype === 'success' });
    }
    console.log('| 질문 | 구성 | 횟수 | 비용 중앙값 (최소~최대) | 읽은 파일 | 서브에이전트 | 인덱스 호출 | 답이 언급한 파일 | 분 |');
    console.log('|---|---|---|---|---|---|---|---|---|');
    for (const [key, all] of [...groups].sort()) {
        const rs = all.filter(r => r.ok);
        const [q, arm] = key.split('|');
        if (!rs.length) { console.log(`| ${q} | ${arm} | 0/${all.length} | - | - | - | - | - | - |`); continue; }
        const col = (k) => rs.map(r => r[k]);
        console.log(`| ${q} | ${arm} | ${rs.length}/${all.length} | $${median(col('cost')).toFixed(2)} ($${Math.min(...col('cost')).toFixed(2)}~$${Math.max(...col('cost')).toFixed(2)}) | ${median(col('files'))} | ${col('sub').join(',')} | ${median(col('indexCalls'))} | ${median(col('cited'))} | ${median(col('min')).toFixed(1)} |`);
    }
}

const outDir = path.resolve(opt('report') ?? opt('out') ?? path.join(PROJECT_ROOT, 'data', 'bench', new Date().toISOString().slice(0, 16).replace(':', '')));
if (!args.includes('--report')) {
    const arms = opt('arms', 'none,index').split(',');
    const unknown = arms.filter(a => !ARMS[a]);
    if (unknown.length) { console.error(`모르는 구성: ${unknown.join(', ')}`); process.exit(1); }
    const only = opt('questions')?.split(',');
    fs.mkdirSync(outDir, { recursive: true });
    const queue = [];
    // 구성을 번갈아 돌려, 시간대에 따른 차이가 한 구성에 몰리지 않게 합니다.
    for (let rep = 1; rep <= Number(opt('reps', '3')); rep++)
        for (const question of questions.filter(q => !only || only.includes(q.id)))
            for (const arm of arms) queue.push({ arm, question, rep });
    console.log(`${queue.length}개 실행, 결과: ${outDir}`);
    await Promise.all(Array.from({ length: Number(opt('jobs', '3')) }, async () => { while (queue.length) await runOne(outDir, queue.shift()); }));
}
report(outDir);
