// 공용 형식: 전용 어댑터가 없는 도구의 대화를 넘길 때 쓰는 단순한 JSONL 입니다.
// 한 줄에 메시지 하나 또는 대화 한 쌍을 적습니다.
//   {"role": "user", "content": "질문"}
//   {"role": "assistant", "content": "답변"}
//   {"question": "질문", "answer": "답변"}
// content 는 문자열이거나 [{ "type": "text", "text": "..." }] 블록 배열입니다.
import path from 'path';
import { textOf, createTurnBuilder } from './util.js';

export const label = '외부 기록';

const USER_ROLES = new Set(['user', 'human']);
const ASSISTANT_ROLES = new Set(['assistant', 'ai', 'model']);

export const matches = (e) => typeof e.role === 'string' || (typeof e.question === 'string' && typeof e.answer === 'string');

export function toTurns(entries, fromLine) {
    const builder = createTurnBuilder();
    for (let i = fromLine; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry) continue;

        if (typeof entry.question === 'string' && typeof entry.answer === 'string') {
            if (entry.question.trim()) {
                builder.question(entry.question.trim());
                builder.answer(entry.answer.trim());
            }
            continue;
        }

        const role = String(entry.role || '').toLowerCase();
        const text = textOf(entry.content).trim();
        if (!text) continue;
        if (USER_ROLES.has(role)) builder.question(text);
        else if (ASSISTANT_ROLES.has(role)) builder.answer(text);
    }
    return builder.result();
}

export function meta(entries, file) {
    const first = entries.find(Boolean) || {};
    return {
        sessionId: String(first.session_id || '') || path.basename(file, '.jsonl'),
        cwd: String(first.cwd || ''),
    };
}
