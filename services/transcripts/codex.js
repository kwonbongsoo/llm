// Codex CLI 세션 기록 (~/.codex/sessions/YYYY/MM/DD/rollout-<시각>-<세션ID>.jsonl)
// 형식은 Codex 공개 소스(openai/codex 의 codex-rs/history, protocol, rollout)의 정의를 따랐고,
// Codex CLI 0.175.0 이 만든 실제 기록으로 확인했습니다.
//
// 줄마다 { timestamp, type, payload } 형태입니다.
//   session_meta                      : payload.id(세션 ID), payload.cwd
//   response_item / message           : 모델과 주고받은 메시지. role=user 에는 Codex가 끼워 넣은
//                                       <environment_context> 같은 블록도 섞여 있습니다.
//   event_msg / user_message          : 사용자가 입력한 글 (이전 기록 방식에만 남음)
//   event_msg / item_completed        : payload.item.type 이 "UserMessage" 면 사용자가 입력한 글 (새 기록 방식)
//
// 질문은 사용자 입력만 따로 적힌 줄(user_message → item_completed)이 있으면 그것을 쓰고,
// 없으면 response_item 의 user 메시지를 씁니다. 한 파일에서는 한 가지만 읽어 중복을 막습니다.
// 답변은 항상 response_item 의 assistant 메시지를 씁니다.
// 작업 도중의 진행 안내(phase 가 "commentary")는 빼고 최종 답변만 남깁니다.
//
// 7일이 지난 기록은 Codex가 .jsonl.zst 로 압축합니다. 압축된 파일은 읽지 않습니다.
import path from 'path';
import { textOf, createTurnBuilder } from './util.js';

export const label = 'Codex';

export const matches = (e) =>
    e.type === 'session_meta' || (typeof e.payload === 'object' && e.payload !== null && ['response_item', 'event_msg', 'turn_context'].includes(e.type));

const USER_MESSAGE_BEGIN = '## My request for Codex:'; // 지침과 요청이 한 메시지에 합쳐진 경우의 구분선

const isMessageItem = (e, role) => e?.type === 'response_item' && e.payload?.type === 'message' && e.payload?.role === role;

// 사용자 질문을 읽는 방법들. 파일에 해당하는 줄이 있는 첫 번째 방법을 씁니다.
const QUESTION_READERS = [
    {
        test: (e) => e?.type === 'event_msg' && e.payload?.type === 'user_message',
        read: (e) => String(e.payload.message || ''),
    },
    {
        test: (e) => e?.type === 'event_msg' && e.payload?.type === 'item_completed' && e.payload?.item?.type === 'UserMessage',
        read: (e) => (Array.isArray(e.payload.item.content) ? e.payload.item.content : [])
            .filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n'),
    },
    {
        test: (e) => isMessageItem(e, 'user'),
        read: (e) => textOf(e.payload.content),
    },
];

function cleanQuestion(raw) {
    const at = raw.indexOf(USER_MESSAGE_BEGIN);
    const text = (at >= 0 ? raw.slice(at + USER_MESSAGE_BEGIN.length) : raw).trim();
    // '<'로 시작하면 Codex가 끼워 넣은 환경 정보나 지침 블록입니다.
    return text.startsWith('<') ? '' : text;
}

export function toTurns(entries, fromLine) {
    const reader = QUESTION_READERS.find(r => entries.some(r.test)) || QUESTION_READERS.at(-1);
    const builder = createTurnBuilder();

    for (let i = fromLine; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry) continue;

        if (reader.test(entry)) {
            const question = cleanQuestion(reader.read(entry));
            if (question) builder.question(question);
        } else if (isMessageItem(entry, 'assistant') && entry.payload.phase !== 'commentary') {
            builder.answer(textOf(entry.payload.content).trim());
        }
    }
    return builder.result();
}

export function meta(entries, file) {
    const sessionMeta = entries.find(e => e?.type === 'session_meta')?.payload;
    const idFromName = path.basename(file, '.jsonl').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)?.[0];
    return {
        sessionId: sessionMeta?.id || idFromName || path.basename(file, '.jsonl'),
        cwd: sessionMeta?.cwd || entries.find(e => e?.type === 'turn_context')?.payload?.cwd || '',
    };
}
