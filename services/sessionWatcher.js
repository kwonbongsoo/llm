// 세션 기록 폴더 감시: 훅이 없는 도구(Codex 등)의 대화를 위키로 정리하기 위한 입력 경로입니다.
// 기록 파일이 바뀌면 훅이 알린 것과 똑같이 세션 정리를 예약합니다.
// 종료 신호는 없으므로, 정리는 항상 세션이 한동안 조용해진 뒤에 시작합니다.
//
// 파일 크기를 주기적으로 확인하는 방식입니다. 파일 변경 알림(fs.watch)과 수정 시각은 쓰지 않습니다.
// Windows에서 Codex처럼 기록 파일을 연 채로 계속 덧붙이는 도구는, 세션이 끝날 때까지
// 변경 알림도 오지 않고 수정 시각도 바뀌지 않기 때문입니다. 크기는 바로 반영됩니다.
//
// .env 예시 (여러 개는 ; 로 구분, "이름=" 은 생략하면 형식을 자동으로 판별):
//   SESSION_WATCH_DIRS=codex=~/.codex/sessions;grok=~/.grok/sessions
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SESSION_WATCH_DIRS } from '../config/env.js';
import { readMeta, isTranscriptFile } from './transcripts/index.js';
import { notifySessionActivity } from './sessionWiki.js';

const POLL_MS = 10000;
const MAX_DEPTH = 6; // Codex는 sessions/연/월/일/파일, Grok은 sessions/폴더/세션/파일

const expandHome = (dir) => (dir === '~' || /^~[\\/]/.test(dir) ? path.join(os.homedir(), dir.slice(1)) : dir);

export function parseWatchDirs(value) {
    return String(value || '').split(';').map(s => s.trim()).filter(Boolean).map(item => {
        const named = item.match(/^([A-Za-z0-9_-]+)=(.+)$/);
        return { source: named ? named[1] : '', dir: path.resolve(expandHome((named ? named[2] : item).trim())) };
    });
}

/** 폴더 아래의 기록 파일과 크기를 모읍니다. { 파일 경로: 크기 } */
export function scanTranscripts(dir, source, sizes = new Map(), depth = 0) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return sizes; }

    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (depth < MAX_DEPTH) scanTranscripts(full, source, sizes, depth + 1);
        } else if (entry.isFile() && isTranscriptFile(full, source)) {
            try { sizes.set(full, fs.statSync(full).size); } catch { /* 방금 지워진 파일 */ }
        }
    }
    return sizes;
}

/**
 * 폴더 하나를 감시합니다. 처음 본 크기는 기준으로만 삼고, 그 뒤 크기가 바뀌거나 새로 생긴 파일을 알립니다.
 * @returns {() => void} 한 번 확인하는 함수 (테스트용)
 */
export function createWatcher({ source, dir }, notify = notifySessionActivity) {
    // 이미 있던 기록은 건드리지 않고, 서버가 켜진 뒤 바뀐 것만 정리합니다.
    let known = scanTranscripts(dir, source);

    return function check() {
        const current = scanTranscripts(dir, source);
        for (const [file, size] of current) {
            if (known.get(file) === size) continue;
            try {
                const { sessionId, cwd } = readMeta(file, source);
                notify({ sessionId, transcriptPath: file, cwd, source });
            } catch (err) {
                console.error(`[세션 감시] 기록을 읽지 못했습니다 (${path.basename(file)}): ${err.message}`);
            }
        }
        known = current;
    };
}

export function startSessionWatchers() {
    for (const target of parseWatchDirs(SESSION_WATCH_DIRS)) {
        if (!fs.existsSync(target.dir)) {
            console.log(`[세션 감시] 폴더가 없어 건너뜁니다: ${target.dir}`);
            continue;
        }
        setInterval(createWatcher(target), POLL_MS);
        console.log(`[세션 감시] ${target.dir} 폴더 감시 시작 (${target.source || '형식 자동 판별'})`);
    }
}
