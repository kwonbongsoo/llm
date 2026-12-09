// 세션 알림 훅 (Stop, SessionEnd 공용): 위키 서버에 "이 세션에 새 대화가 생겼다"고 알립니다.
// 대화 내용은 보내지 않고 세션 ID와 기록 파일 위치만 보냅니다. 정리 시점은 서버가 정합니다.
//   - Stop       : 답변이 끝날 때마다. 서버는 세션이 한동안 조용해지면 정리합니다.
//   - SessionEnd : 세션을 종료하거나 /clear 할 때. 서버는 기다리지 않고 바로 정리합니다.
//
// Claude Code용으로 만들었지만 Codex CLI와 Grok CLI에서도 그대로 동작합니다.
//   Claude Code : session_id, transcript_path, hook_event_name
//   Codex       : Claude Code와 같은 필드. ~/.codex/hooks.json 에 따로 등록해야 합니다.
//   Grok        : sessionId, hookEventName, workspaceRoot. ~/.claude/settings.json 의 훅을 읽어 실행합니다.
//                 (기록 파일 위치는 세션 폴더에서 찾습니다)
// Claude Code와 Codex는 입력이 같아 구분하지 않고, 기록 형식은 서버가 파일 내용으로 판별합니다.
//
// 원칙: 어떤 경우에도 AI 도구를 방해하지 않습니다.
//   - 항상 종료 코드 0으로 끝납니다. (Stop 훅은 종료 코드 2일 때만 작업을 막습니다)
//   - 표준 출력에는 아무것도 쓰지 않습니다.
//   - 위키 서버가 꺼져 있으면 짧은 제한 시간 뒤 조용히 포기합니다.
//   - 실패 내역은 logs/claude-hook.log 에만 남깁니다.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const WIKI_SERVER_URL = process.env.WIKI_SERVER_URL || 'http://localhost:3000';
const REQUEST_TIMEOUT_MS = 2000;

const LOG_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'logs', 'claude-hook.log');

function log(message) {
    try {
        fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
        fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`, 'utf-8');
    } catch { /* 로그 실패도 무시 */ }
}

async function readStdin() {
    let data = '';
    for await (const chunk of process.stdin) data += chunk;
    return data;
}

// Grok 세션의 대화 기록(chat_history.jsonl)을 찾습니다.
function findGrokTranscript(sessionId, hintedPath) {
    const FILE = 'chat_history.jsonl';
    if (hintedPath) {
        const beside = path.join(path.dirname(hintedPath), FILE);
        if (fs.existsSync(beside)) return beside;
    }
    if (!/^[\w.-]+$/.test(sessionId) || sessionId.includes('..')) return '';

    const sessionsDir = path.join(process.env.GROK_HOME || path.join(os.homedir(), '.grok'), 'sessions');
    if (!fs.existsSync(sessionsDir)) return '';
    for (const group of fs.readdirSync(sessionsDir)) {
        const candidate = path.join(sessionsDir, group, sessionId, FILE);
        if (fs.existsSync(candidate)) return candidate;
    }
    return '';
}

/** 훅 입력을 서버에 보낼 알림으로 바꿉니다. 보낼 것이 없으면 null. */
function toNotification(input) {
    const sessionId = input.session_id || input.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return null;
    if (input.subagentType) return null; // 서브에이전트 세션의 종료는 본 세션이 아닙니다.

    const isGrok = input.hookEventName !== undefined && input.workspaceRoot !== undefined;
    const transcriptPath = isGrok ? findGrokTranscript(sessionId, input.transcript_path) : input.transcript_path;
    if (!transcriptPath) return null;

    const event = String(input.hook_event_name || input.hookEventName || '');
    return {
        session_id: sessionId,
        transcript_path: transcriptPath,
        cwd: input.cwd || input.workspaceRoot || '',
        source: isGrok ? 'grok' : '', // 비우면 서버가 기록 내용으로 형식을 판별합니다 (Claude Code, Codex)
        ended: /^session_?end$/i.test(event),
    };
}

async function main() {
    const notification = toNotification(JSON.parse(await readStdin()));
    if (!notification) return;

    const response = await fetch(`${WIKI_SERVER_URL}/wiki/session-activity`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(notification),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) log(`위키 서버 응답 오류: HTTP ${response.status}`);
}

main()
    .catch(err => log(`전송 실패: ${err?.cause?.code || err?.name || ''} ${err?.message || err}`))
    .finally(() => process.exit(0));
