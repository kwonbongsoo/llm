// Claude Code 세션 기록에서 토큰 사용량과 도구 사용을 합산합니다.
// 같은 작업을 인덱스 있이/없이 한 두 세션을 비교해, 인덱스가 실제로 토큰을 줄였는지 확인하는 용도입니다.
//
// 세션 기록 형식에서 주의할 점
// - 한 API 응답이 블록(thinking, text, tool_use)마다 여러 줄로 기록되고 줄마다 같은 usage가 반복됩니다.
//   그래서 message.id 로 한 번만 셉니다.
// - 서브에이전트(Explore 등)의 기록은 <세션ID>/subagents/*.jsonl 에 따로 있습니다. 이것도 합산합니다.
import fs from 'fs';
import os from 'os';
import path from 'path';

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const INDEX_TOOLS = /(^|__)(get_overview|get_dir_summary|get_file_summary|search_index)$/;

function toolCategory(name) {
    if (INDEX_TOOLS.test(name)) return '코드 인덱스';
    if (['Read', 'Grep', 'Glob'].includes(name) || /(^|__)(find_symbol|get_symbols_overview|search_for_pattern|find_referencing_symbols|read_file)$/.test(name)) return '파일 읽기·검색';
    if (['Bash', 'PowerShell'].includes(name)) return '셸';
    if (['Edit', 'Write', 'NotebookEdit', 'MultiEdit'].includes(name) || /(^|__)(replace_symbol_body|insert_after_symbol|insert_before_symbol)$/.test(name)) return '수정';
    if (['Agent', 'Task'].includes(name)) return '서브에이전트';
    return '기타';
}

function readEntries(file) {
    return fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean)
        .map(line => { try { return JSON.parse(line); } catch { return null; } })
        .filter(Boolean);
}

const textLength = (content) =>
    typeof content === 'string' ? content.length
        : Array.isArray(content) ? content.reduce((n, c) => n + (c?.type === 'text' ? (c.text || '').length : 0), 0) : 0;

// ── 세션 찾기 ────────────────────────────────────────────

/** 기록 파일 경로, 세션 ID, 또는 ID 앞부분(8자 이상)으로 기록 파일을 찾습니다. */
export function resolveTranscript(arg) {
    if (fs.existsSync(arg) && fs.statSync(arg).isFile()) return path.resolve(arg);
    if (arg.length < 8 || !fs.existsSync(PROJECTS_DIR)) return null;
    for (const project of fs.readdirSync(PROJECTS_DIR)) {
        const dir = path.join(PROJECTS_DIR, project);
        if (!fs.statSync(dir).isDirectory()) continue;
        const hit = fs.readdirSync(dir).find(f => f.endsWith('.jsonl') && f.startsWith(arg));
        if (hit) return path.join(dir, hit);
    }
    return null;
}

/** 레포 폴더에서 연 세션 목록 (최근 순). Claude Code는 폴더 경로의 영숫자 외 문자를 '-'로 바꾼 이름으로 저장합니다. */
export function listSessions(repoDir, limit = 15) {
    const dir = path.join(PROJECTS_DIR, path.resolve(repoDir).replace(/[^a-zA-Z0-9]/g, '-'));
    if (!fs.existsSync(dir)) return { dir, sessions: [] };
    const sessions = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))
        .map(f => ({ file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, limit)
        .map(({ file, mtime }) => {
            const entries = readEntries(file);
            const title = entries.filter(e => e.type === 'ai-title').at(-1)?.aiTitle
                ?? entries.filter(e => e.type === 'last-prompt').at(-1)?.lastPrompt ?? '';
            return { id: path.basename(file, '.jsonl'), mtime: new Date(mtime), title };
        });
    return { dir, sessions };
}

// ── 분석 ─────────────────────────────────────────────────

function emptyUsage() {
    return { calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, peakContext: 0 };
}

function addUsage(acc, usage) {
    const input = usage.input_tokens || 0;
    const cacheWrite = usage.cache_creation_input_tokens || 0;
    const cacheRead = usage.cache_read_input_tokens || 0;
    acc.calls++;
    acc.input += input;
    acc.cacheWrite += cacheWrite;
    acc.cacheRead += cacheRead;
    acc.output += usage.output_tokens || 0;
    acc.peakContext = Math.max(acc.peakContext, input + cacheWrite + cacheRead);
}

/** 기록 파일 하나(본 세션 또는 서브에이전트)를 분석합니다. */
function analyzeFile(file, stats) {
    const seen = new Set();
    const toolNameById = new Map();

    for (const e of readEntries(file)) {
        if (e.timestamp) {
            const t = Date.parse(e.timestamp);
            if (!Number.isNaN(t)) { stats.first = Math.min(stats.first, t); stats.last = Math.max(stats.last, t); }
        }

        if (e.type === 'assistant' && e.message) {
            const { id, usage, model, content } = e.message;
            if (usage && id && !seen.has(id)) {
                seen.add(id);
                addUsage(e.isSidechain ? stats.subagent : stats.main, usage);
                if (model) stats.models.add(model);
            }
            for (const block of Array.isArray(content) ? content : []) {
                if (block.type !== 'tool_use') continue;
                toolNameById.set(block.id, block.name);
                const tool = stats.tools.get(block.name) ?? { calls: 0, resultChars: 0 };
                tool.calls++;
                stats.tools.set(block.name, tool);

                const filePath = block.input?.file_path ?? block.input?.path ?? block.input?.relative_path;
                if (typeof filePath === 'string') {
                    if (block.name === 'Read' || /(^|__)(get_file_summary|find_symbol|get_symbols_overview|read_file)$/.test(block.name)) stats.readFiles.add(filePath);
                    if (toolCategory(block.name) === '수정') stats.editedFiles.add(filePath);
                }
            }
        }

        if (e.type === 'user' && Array.isArray(e.message?.content)) {
            for (const block of e.message.content) {
                if (block.type !== 'tool_result') continue;
                const name = toolNameById.get(block.tool_use_id);
                const tool = name && stats.tools.get(name);
                if (tool) tool.resultChars += textLength(block.content);
            }
        }

        // 사용자가 직접 입력한 질문 수 (도구 결과와 시스템이 끼워 넣은 메시지는 제외)
        if (e.type === 'user' && !e.isSidechain && !e.isMeta && !e.isCompactSummary) {
            const c = e.message?.content;
            const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(b => b.type === 'text').map(b => b.text).join('\n') : '';
            const cleaned = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
            if (cleaned && !cleaned.startsWith('<')) stats.prompts++;
        }
    }
}

export function analyzeSession(transcriptPath) {
    const stats = {
        id: path.basename(transcriptPath, '.jsonl'),
        file: transcriptPath,
        main: emptyUsage(),
        subagent: emptyUsage(),
        tools: new Map(),
        readFiles: new Set(),
        editedFiles: new Set(),
        models: new Set(),
        prompts: 0,
        subagentFiles: 0,
        first: Infinity,
        last: -Infinity,
    };

    analyzeFile(transcriptPath, stats);
    const subDir = path.join(path.dirname(transcriptPath), stats.id, 'subagents');
    if (fs.existsSync(subDir)) {
        for (const f of fs.readdirSync(subDir).filter(f => f.endsWith('.jsonl'))) {
            stats.subagentFiles++;
            analyzeFile(path.join(subDir, f), stats);
        }
    }
    return stats;
}

// ── 출력 ─────────────────────────────────────────────────

const fmt = (n) => Math.round(n).toLocaleString('en-US');
const total = (s) => ({
    calls: s.main.calls + s.subagent.calls,
    input: s.main.input + s.subagent.input,
    cacheWrite: s.main.cacheWrite + s.subagent.cacheWrite,
    cacheRead: s.main.cacheRead + s.subagent.cacheRead,
    output: s.main.output + s.subagent.output,
});
const processed = (u) => u.input + u.cacheWrite + u.cacheRead;

function categoryTotals(stats) {
    const totals = new Map();
    for (const [name, t] of stats.tools) {
        const c = toolCategory(name);
        const acc = totals.get(c) ?? { calls: 0, resultChars: 0 };
        acc.calls += t.calls;
        acc.resultChars += t.resultChars;
        totals.set(c, acc);
    }
    return totals;
}

const CATEGORY_ORDER = ['코드 인덱스', '파일 읽기·검색', '셸', '수정', '서브에이전트', '기타'];

/** 측정 표의 행들: [이름, 값 계산 함수] */
function rows(s) {
    const t = total(s);
    const cats = categoryTotals(s);
    const minutes = Number.isFinite(s.first) ? (s.last - s.first) / 60000 : 0;
    return [
        ['질문 수', s.prompts],
        ['걸린 시간(분)', minutes.toFixed(1)],
        ['API 호출', t.calls],
        ['  서브에이전트 호출분', s.subagent.calls],
        ['처리한 입력 토큰 (합계)', processed(t)],
        ['  캐시 없이 입력', t.input],
        ['  캐시 쓰기', t.cacheWrite],
        ['  캐시 읽기', t.cacheRead],
        ['출력 토큰', t.output],
        ['최대 컨텍스트 (본 세션)', s.main.peakContext],
        ...CATEGORY_ORDER.flatMap(c => {
            const v = cats.get(c);
            // 두 세션을 나란히 놓으려면 행 수가 같아야 하므로, 호출이 없어도 두 줄을 모두 냅니다.
            return [[`${c} 호출`, v?.calls ?? 0], [`  ${c} 결과 글자 수`, v?.resultChars ?? 0]];
        }),
        ['읽은 파일 수', s.readFiles.size],
        ['  그중 수정한 파일', [...s.readFiles].filter(f => s.editedFiles.has(f)).length],
    ];
}

const cell = (v) => (typeof v === 'number' ? fmt(v) : String(v));

export function formatReport(statsList, { showFiles = false } = {}) {
    const out = [];
    for (const [i, s] of statsList.entries()) {
        out.push(`[${String.fromCharCode(65 + i)}] ${s.id}  (모델: ${[...s.models].join(', ') || '?'}${s.subagentFiles ? `, 서브에이전트 기록 ${s.subagentFiles}개` : ''})`);
    }
    out.push('');

    const table = statsList.map(rows);
    const labels = table[0].map(r => r[0]);
    // 터미널에서 한글은 두 칸을 차지하므로 화면 너비로 맞춥니다.
    const visualWidth = (s) => [...s].reduce((n, ch) => n + (ch.charCodeAt(0) >= 0x1100 && ch !== '·' ? 2 : 1), 0);
    const labelWidth = Math.max(...labels.map(visualWidth)) + 2;
    const colWidth = 14;
    const pad = (s, w) => s + ' '.repeat(Math.max(0, w - visualWidth(s)));

    const header = pad('', labelWidth) + statsList.map((_, i) => `[${String.fromCharCode(65 + i)}]`.padStart(colWidth)).join('')
        + (statsList.length === 2 ? 'B/A'.padStart(10) : '');
    out.push(header);
    labels.forEach((label, r) => {
        const values = table.map(rowsOf => rowsOf[r][1]);
        let line = pad(label, labelWidth) + values.map(v => cell(v).padStart(colWidth)).join('');
        if (statsList.length === 2) {
            const [a, b] = values.map(Number);
            line += (a > 0 && Number.isFinite(b) ? `${Math.round((b / a) * 100)}%` : '-').padStart(10);
        }
        out.push(line);
    });

    out.push('', '도구별 호출 (결과 글자 수)');
    for (const [i, s] of statsList.entries()) {
        const tools = [...s.tools].sort((a, b) => b[1].calls - a[1].calls)
            .map(([name, t]) => `${name.replace(/^mcp__/, '')} ${t.calls}회(${fmt(t.resultChars)}자)`);
        out.push(`[${String.fromCharCode(65 + i)}] ${tools.join(', ') || '없음'}`);
    }

    if (showFiles) {
        for (const [i, s] of statsList.entries()) {
            out.push('', `[${String.fromCharCode(65 + i)}] 읽은 파일 (* = 수정함)`);
            for (const f of [...s.readFiles].sort()) out.push(`  ${s.editedFiles.has(f) ? '*' : ' '} ${f}`);
        }
    }

    out.push('',
        '참고',
        '- "처리한 입력 토큰"은 API 호출마다 모델이 읽은 입력(캐시 포함)의 합계입니다. 캐시 읽기는 요금이 훨씬 싸므로 캐시 쓰기/캐시 없이 입력을 함께 보세요.',
        '- "결과 글자 수"는 도구 결과가 컨텍스트에 들어간 양입니다. 인덱스가 효과가 있다면 파일 읽기·검색 쪽이 줄어야 합니다.',
        '- 읽었지만 수정하지 않은 파일이 많다면 탐색이 헤맸다는 신호일 수 있습니다. --files 로 목록을 보고 엉뚱한 파일을 직접 세어 보세요.');
    return out.join('\n');
}
