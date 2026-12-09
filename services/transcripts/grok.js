// Grok CLI 세션 기록 (~/.grok/sessions/<작업 폴더를 URL 인코딩한 이름>/<세션ID>/chat_history.jsonl)
// Grok CLI 1.0.106 이 만든 실제 기록과 Grok에 들어 있는 사용자 안내서(17-sessions.md)로 확인했습니다.
//
// 줄마다 type 이 있습니다.
//   user         : content 는 텍스트 블록 배열. 사용자가 입력한 글은 <user_query>...</user_query> 로 감싸져 있고,
//                  Grok이 끼워 넣은 것(환경 정보, 알림, 압축 요약)에는 synthetic_reason 이 있거나 다른 태그로 시작합니다.
//   assistant    : content 는 문자열. 도구를 부르는 중간 메시지에는 tool_calls 가 있습니다.
//   reasoning, tool_result, system : 읽지 않습니다.
//
// 같은 세션 폴더에 events.jsonl, updates.jsonl 같은 다른 .jsonl 도 있으므로 chat_history.jsonl 만 기록으로 봅니다.
// /compact 나 /rewind 를 쓰면 이 파일이 다시 쓰여 줄 수가 줄어들 수 있습니다.
import fs from 'fs';
import path from 'path';
import { textOf, createTurnBuilder } from './util.js';

export const label = 'Grok';

const TRANSCRIPT_FILE = 'chat_history.jsonl';
export const isTranscriptFile = (file) => path.basename(file) === TRANSCRIPT_FILE;

// Claude Code 기록은 message 안에, 공용 형식은 role 에 내용이 있어서 구분됩니다.
export const matches = (e) =>
    e.type === 'tool_result' && typeof e.tool_call_id === 'string'
    || ['user', 'assistant', 'system'].includes(e.type) && e.content !== undefined && e.message === undefined && e.role === undefined;

function userQuery(entry) {
    if (entry.synthetic_reason) return '';
    const text = textOf(entry.content).trim();
    const wrapped = text.match(/<user_query>([\s\S]*?)<\/user_query>/);
    if (wrapped) return wrapped[1].trim();
    return text.startsWith('<') ? '' : text;
}

export function toTurns(entries, fromLine) {
    const builder = createTurnBuilder();
    for (let i = fromLine; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry) continue;

        if (entry.type === 'user') {
            const question = userQuery(entry);
            if (question) builder.question(question);
        } else if (entry.type === 'assistant' && !(Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0)) {
            // 도구를 부르면서 한 말은 진행 안내이므로 빼고, 최종 답변만 남깁니다.
            builder.answer(textOf(entry.content).trim());
        }
    }
    return builder.result();
}

export function meta(entries, file) {
    const sessionDir = path.dirname(file);
    let info = {};
    try { info = JSON.parse(fs.readFileSync(path.join(sessionDir, 'summary.json'), 'utf-8')).info || {}; } catch { /* 없으면 폴더 이름으로 */ }

    let cwdFromDir = '';
    try { cwdFromDir = decodeURIComponent(path.basename(path.dirname(sessionDir))); } catch { /* 긴 경로는 인코딩 대신 줄임 이름을 씁니다 */ }

    return { sessionId: info.id || path.basename(sessionDir), cwd: info.cwd || cwdFromDir };
}
