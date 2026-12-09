// 세션 기록 파일을 "질문 + 답변" 목록으로 바꿉니다.
// 기록 형식은 도구마다 다르므로 형식별 어댑터(claude, codex, grok, generic)가 해석을 맡습니다.
// 새 도구를 지원하려면 이 폴더에 어댑터를 추가하고 ADAPTERS에 등록합니다.
//
// 어댑터가 내보내는 것
//   label                       위키 문서의 출처에 적을 이름
//   matches(entry)              이 형식의 줄인지 (형식 자동 판별용)
//   toTurns(entries, fromLine)  fromLine 줄부터 읽어 [{ question, answer }]
//   meta(entries, file)         { sessionId, cwd }
//   isTranscriptFile(file)      (선택) 폴더 감시에서 이 파일이 대화 기록인지. 없으면 .jsonl 전부
import fs from 'fs';
import * as claude from './claude.js';
import * as codex from './codex.js';
import * as grok from './grok.js';
import * as generic from './generic.js';

// 자동 판별은 이 순서로 시도합니다.
const ADAPTERS = { codex, claude, grok, generic };
const SNIFF_ENTRIES = 50;

// 줄 번호가 유지되도록, 해석하지 못한 줄은 null로 둡니다.
function readEntries(file) {
    const lines = fs.readFileSync(file, 'utf-8').split('\n');
    lines.pop(); // 마지막 조각은 빈 문자열이거나 아직 쓰는 중인 줄이므로 제외
    return lines.map(line => {
        if (!line.trim()) return null;
        try { return JSON.parse(line); } catch { return null; }
    });
}

function detect(entries) {
    const sample = entries.filter(e => e && typeof e === 'object').slice(0, SNIFF_ENTRIES);
    return Object.keys(ADAPTERS).find(key => sample.some(e => ADAPTERS[key].matches(e))) || 'generic';
}

// source가 등록된 어댑터 이름이면 그것을 쓰고, 아니면 파일 내용으로 판별합니다.
// 등록되지 않은 이름(예: "grok")은 출처 표시에만 씁니다.
function resolve(source, entries) {
    const name = String(source || '').trim();
    const key = ADAPTERS[name.toLowerCase()] ? name.toLowerCase() : detect(entries);
    const known = Boolean(ADAPTERS[name.toLowerCase()]);
    return { adapter: ADAPTERS[key], label: name && !known ? name : ADAPTERS[key].label };
}

/**
 * @returns {{ turns: {question: string, answer: string}[], totalLines: number, label: string }}
 */
export function readTurns(transcriptPath, fromLine = 0, source = '') {
    const entries = readEntries(transcriptPath);
    const { adapter, label } = resolve(source, entries);
    return { turns: adapter.toTurns(entries, fromLine), totalLines: entries.length, label };
}

/** 폴더 감시에서 이 파일을 대화 기록으로 볼지 정합니다. */
export function isTranscriptFile(file, source = '') {
    if (!file.endsWith('.jsonl')) return false;
    const adapter = ADAPTERS[String(source || '').trim().toLowerCase()];
    return adapter?.isTranscriptFile ? adapter.isTranscriptFile(file) : true;
}

/** @returns {{ sessionId: string, cwd: string }} */
export function readMeta(transcriptPath, source = '') {
    const entries = readEntries(transcriptPath);
    return resolve(source, entries).adapter.meta(entries, transcriptPath);
}
