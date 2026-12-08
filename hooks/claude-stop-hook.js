// Claude Code 훅 (Stop, SessionEnd 공용): 위키 서버에 "이 세션에 새 대화가 생겼다"고 알립니다.
// 대화 내용은 보내지 않고 세션 ID와 기록 파일 위치만 보냅니다. 정리 시점은 서버가 정합니다.
//   - Stop       : 답변이 끝날 때마다. 서버는 세션이 한동안 조용해지면 정리합니다.
//   - SessionEnd : 세션을 종료하거나 /clear 할 때. 서버는 기다리지 않고 바로 정리합니다.
//
// 원칙: 어떤 경우에도 Claude Code를 방해하지 않습니다.
//   - 항상 종료 코드 0으로 끝납니다. (Stop 훅은 종료 코드 2일 때만 Claude를 막습니다)
//   - 표준 출력에는 아무것도 쓰지 않습니다.
//   - 위키 서버가 꺼져 있으면 짧은 제한 시간 뒤 조용히 포기합니다.
//   - 실패 내역은 logs/claude-hook.log 에만 남깁니다.
import fs from 'fs';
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

async function main() {
    const input = JSON.parse(await readStdin());
    if (!input.session_id || !input.transcript_path) return;

    const response = await fetch(`${WIKI_SERVER_URL}/wiki/session-activity`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            session_id: input.session_id,
            transcript_path: input.transcript_path,
            cwd: input.cwd || '',
            ended: input.hook_event_name === 'SessionEnd',
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) log(`위키 서버 응답 오류: HTTP ${response.status}`);
}

main()
    .catch(err => log(`전송 실패: ${err?.cause?.code || err?.name || ''} ${err?.message || err}`))
    .finally(() => process.exit(0));
