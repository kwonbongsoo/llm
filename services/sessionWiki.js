import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';

import { llm } from './llm.js';
import { readTurns } from './transcripts/index.js';
import { writeWiki, saveConversationWiki } from './wikiMaker.js';
import { SESSION_TOPIC_PROMPT, SESSION_WRITER_PROMPT } from '../config/prompts.js';
import { SESSION_IDLE_MINUTES, SESSION_CHUNK_CHARS, SESSION_MIN_CHARS } from '../config/env.js';

// 세션별 진행 상태 파일: { [sessionId]: { transcriptPath, cwd, source, processedLines, pending, lastActivityAt, lastSize } }
// lastActivityAt, lastSize = 마지막으로 변화를 확인한 시각과 그때의 파일 크기 (조용한지 판단하는 데 씁니다)
// source = 기록 형식 또는 도구 이름 (claude, codex 등). 비어 있으면 파일 내용으로 판별합니다.
// processedLines = 기록 파일에서 이미 위키로 정리한 줄 수. 다음 정리는 그 뒤부터 시작합니다.
const STATE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'session-state.json');
const IDLE_MS = SESSION_IDLE_MINUTES * 60 * 1000;
const END_DELAY_MS = 3000; // 세션 종료 알림을 받은 뒤 기록 파일이 마저 쓰이길 기다리는 시간

let state = {};
try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')); } catch { /* 첫 실행 */ }

const timers = new Map();
let queue = Promise.resolve(); // 세션 정리는 한 번에 하나씩 순서대로 처리

function saveState() {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
}

const fileSize = (file) => { try { return fs.statSync(file).size; } catch { return -1; } };

function schedule(sessionId, delayMs, force = false) {
    clearTimeout(timers.get(sessionId));
    timers.set(sessionId, setTimeout(() => onTimer(sessionId, force), delayMs));
}

/**
 * 훅이나 세션 폴더 감시가 "이 세션에 새 대화가 생겼다"고 알릴 때 호출됩니다.
 * ended=true(세션 종료)면 기다리지 않고 곧바로 정리합니다.
 */
export function notifySessionActivity({ sessionId, transcriptPath, cwd, source, ended = false }) {
    state[sessionId] = {
        processedLines: 0,
        ...state[sessionId],
        transcriptPath,
        cwd: cwd || '',
        source: source || state[sessionId]?.source || '',
        pending: true,
        lastActivityAt: Date.now(),
        lastSize: fileSize(transcriptPath),
        notifyCount: (state[sessionId]?.notifyCount || 0) + 1,
    };
    saveState();
    schedule(sessionId, ended ? END_DELAY_MS : IDLE_MS, ended);
}

// 서버 시작 시: 꺼지기 전에 정리하지 못한 세션을 다시 예약합니다.
export function restorePendingSessions() {
    const pendingIds = Object.keys(state).filter(id => state[id].pending);
    if (pendingIds.length > 0) console.log(`[세션 정리] 정리 대기 중이던 세션 ${pendingIds.length}개를 다시 예약합니다.`);
    pendingIds.forEach(id => schedule(id, 5000));
}

function onTimer(sessionId, force) {
    const session = state[sessionId];
    if (!session?.pending) return;

    if (!fs.existsSync(session.transcriptPath)) {
        session.pending = false;
        saveState();
        return;
    }

    // 조용한지는 기록 파일이 마지막으로 바뀐 때를 기준으로 판단합니다.
    // (AI가 긴 작업을 하는 중이면 파일이 계속 갱신되므로, 작업 도중에 정리가 시작되지 않습니다)
    // 수정 시각만으로는 부족합니다. Windows에서 파일을 연 채로 덧붙이는 도구(Codex)는 세션이 끝날 때까지
    // 수정 시각이 바뀌지 않으므로, 알림을 받은 시각과 파일 크기의 변화도 함께 봅니다.
    if (!force) {
        const stat = fs.statSync(session.transcriptPath);
        if (stat.size !== session.lastSize) {
            session.lastSize = stat.size;
            session.lastActivityAt = Date.now();
            saveState();
        }
        const idleFor = Date.now() - Math.max(stat.mtimeMs, session.lastActivityAt || 0);
        if (idleFor < IDLE_MS) return schedule(sessionId, IDLE_MS - idleFor + 1000);
    }

    queue = queue.then(() => processSession(sessionId)).catch(err => {
        // 모델 서버가 꺼져 있는 경우 등. 진행 위치를 그대로 두고 나중에 다시 시도합니다.
        console.error(`[세션 정리] 실패, ${SESSION_IDLE_MINUTES}분 뒤 다시 시도합니다: ${err.message}`);
        schedule(sessionId, IDLE_MS, true);
    });
}

// 대화 하나를 모델에 넘길 글로 만듭니다. 대화 하나가 구간 한도를 넘으면 답변 뒷부분을 자릅니다.
function formatTurn(turn, number) {
    const maxAnswer = Math.max(1000, SESSION_CHUNK_CHARS - turn.question.length - 200);
    const answer = turn.answer.length > maxAnswer ? `${turn.answer.slice(0, maxAnswer)}\n...(이하 생략)` : turn.answer;
    return `[대화 ${number}]\n[사용자 질문]\n${turn.question.slice(0, SESSION_CHUNK_CHARS)}\n\n[AI 답변]\n${answer}`;
}

// 대화 목록을 글자 수 한도 안에서 구간으로 나눕니다. (대화 중간에서 끊지 않습니다)
function splitIntoChunks(turns) {
    const chunks = [];
    let current = [];
    let size = 0;

    for (const turn of turns) {
        const turnSize = Math.min(turn.question.length + turn.answer.length, SESSION_CHUNK_CHARS);
        if (current.length > 0 && size + turnSize > SESSION_CHUNK_CHARS) {
            chunks.push(current);
            current = [];
            size = 0;
        }
        current.push(turn);
        size += turnSize;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
}

// 1단계: 구간 안에서 보관할 주제와 해당 대화 번호를 고릅니다.
async function findTopics(chunk) {
    const numbered = chunk.map((turn, i) => formatTurn(turn, i + 1)).join('\n\n');
    const res = await llm.invoke([new SystemMessage(SESSION_TOPIC_PROMPT), new HumanMessage(numbered)]);

    let parsed;
    try {
        parsed = JSON.parse(res.content.match(/\{[\s\S]*\}/)[0]);
    } catch {
        console.log('[세션 정리] 주제 목록을 해석하지 못해 이 구간 전체를 한 주제로 처리합니다.');
        return [{ title: '', turns: chunk }];
    }

    return (Array.isArray(parsed.topics) ? parsed.topics : [])
        .map(topic => ({
            title: String(topic.title || ''),
            turns: [...new Set(Array.isArray(topic.turns) ? topic.turns : [])]
                .filter(n => Number.isInteger(n) && n >= 1 && n <= chunk.length)
                .sort((a, b) => a - b)
                .map(n => chunk[n - 1]),
        }))
        .filter(topic => topic.turns.length > 0);
}

// 2단계: 주제 하나를 관련 대화만 보고 문서로 작성해 저장합니다.
async function writeTopic(topic, sourceNote, source) {
    const related = topic.turns.map((turn, i) => formatTurn(turn, i + 1)).join('\n\n');
    const content = await writeWiki(SESSION_WRITER_PROMPT, `[주제]\n${topic.title || '(대화 내용에서 직접 정하세요)'}\n\n${related}`);
    return saveConversationWiki(content, topic.turns, sourceNote, source);
}

async function processSession(sessionId) {
    const session = state[sessionId];
    const notifyCountAtStart = session.notifyCount;
    // 정리하는 동안 새 알림이 왔으면 대기 상태를 유지해서, 예약된 다음 정리가 그대로 실행되게 합니다.
    const finish = () => {
        session.pending = session.notifyCount !== notifyCountAtStart;
        saveState();
    };

    const { turns, totalLines, label } = readTurns(session.transcriptPath, session.processedLines, session.source);
    const answerChars = turns.reduce((sum, t) => sum + t.answer.length, 0);

    // 기록 파일이 줄어든 경우(대화 압축이나 되돌리기로 다시 쓰임)에는 이미 정리한 내용과 겹칠 수 있으므로,
    // 지금 위치를 새 기준으로 삼고 그 뒤에 생기는 대화부터 정리합니다.
    if (totalLines < session.processedLines) {
        console.log(`[세션 정리] 기록이 줄어들어 위치를 다시 맞춥니다 (${sessionId.slice(0, 8)}): ${session.processedLines} → ${totalLines}`);
        session.processedLines = totalLines;
        return finish();
    }

    // 새 내용이 너무 적으면 진행 위치를 그대로 두고, 다음 대화와 함께 정리합니다.
    if (turns.length === 0 || answerChars < SESSION_MIN_CHARS) return finish();

    const project = path.basename(session.cwd || '') || '알 수 없음';
    const sourceNote = `출처: ${label} / ${project} / 세션 ${sessionId.slice(0, 8)}`;
    const chunks = splitIntoChunks(turns);
    console.log(`[세션 정리] ${project} (${sessionId.slice(0, 8)}): 새 대화 ${turns.length}개, 구간 ${chunks.length}개`);

    let saved = 0;
    for (const chunk of chunks) {
        for (const topic of await findTopics(chunk)) {
            const title = await writeTopic(topic, sourceNote, label);
            console.log(`[세션 정리] 위키 저장 완료: ${title} (대화 ${topic.turns.length}개)`);
            saved++;
        }
    }
    if (saved === 0) console.log('[세션 정리] 보관할 주제가 없어 저장을 생략합니다.');

    session.processedLines = totalLines;
    finish();
    console.log('');
}
