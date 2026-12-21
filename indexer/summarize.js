// 로컬 모델로 파일 → 디렉터리 → 개요 요약을 만듭니다.
// 모델 호출은 한 번에 하나씩입니다. (llama-server -np 1 기준. 세션 정리와 겹치면 서버가 순서대로 처리)
import { HumanMessage, SystemMessage, AIMessage } from '@langchain/core/messages';
import { wikiLlm, createIndexLlm } from '../services/llm.js';
import { HANJA_OR_KANA, jsonGrammar } from '../services/grammar.js';
import { LLM_URL, INDEX_FILE_MAX_CHARS } from '../config/env.js';
import {
    INDEX_FILE_PROMPT, INDEX_FILE_SCHEMA,
    INDEX_DIR_PROMPT, INDEX_DIR_SCHEMA,
    INDEX_OVERVIEW_PROMPT,
} from '../config/prompts.js';

/** 모델 서버에 연결할 수 없을 때. 인덱서는 이 오류를 받으면 진행을 멈추고 다음 실행으로 미룹니다. */
export class ModelUnavailableError extends Error {}

/** 요약 시작 전에 모델 서버가 켜져 있는지 확인합니다. */
export async function checkModelServer() {
    try {
        const res = await fetch(`${LLM_URL.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(3000) });
        return res.ok;
    } catch {
        return false;
    }
}

const isConnectionError = (err) =>
    /ECONNREFUSED|ECONNRESET|fetch failed|Connection error|socket hang up/i.test(`${err?.message} ${err?.cause?.code ?? ''}`);

const collectStrings = (value) =>
    typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(collectStrings)
        : value && typeof value === 'object' ? Object.values(value).flatMap(collectStrings) : [];

// 스키마마다 문법이 다르므로 모델을 스키마별로 하나씩 만들어 둡니다.
const indexLlms = new Map();
function indexLlmFor(schema) {
    if (!indexLlms.has(schema)) indexLlms.set(schema, createIndexLlm(jsonGrammar(schema)));
    return indexLlms.get(schema);
}

/**
 * 스키마를 문법으로 강제해 JSON을 받습니다. 같은 문법이 문자열 안의 한자/일본어도 막습니다.
 * - 해석에 실패하면 한 번 다시 요청합니다.
 * - 문법을 무시하는 모델 서버라서 한자/일본어가 섞이면 한글로 다시 쓰게 한 번 요청합니다.
 */
async function invokeJson(systemPrompt, userContent, schema) {
    const model = indexLlmFor(schema);
    const messages = [new SystemMessage(systemPrompt), new HumanMessage(userContent)];

    const call = async (msgs) => {
        try {
            return await model.invoke(msgs);
        } catch (err) {
            if (isConnectionError(err)) throw new ModelUnavailableError(err.message);
            throw err;
        }
    };
    const parse = (res) => { try { return JSON.parse(res.content); } catch { return null; } };

    let res = await call(messages);
    let data = parse(res);
    if (!data) {
        // 출력 한도에 걸려 JSON이 잘린 경우가 대부분입니다. 같은 요청을 한 번 더 보냅니다.
        res = await call(messages);
        data = parse(res);
        if (!data) throw new Error(`JSON 해석 실패 (finish_reason: ${res.response_metadata?.finish_reason ?? '?'})`);
    }

    if (collectStrings(data).some(s => HANJA_OR_KANA.test(s))) {
        const retry = parse(await call([
            ...messages,
            new AIMessage(res.content),
            new HumanMessage('방금 출력에 한자 또는 일본어 문자가 섞여 있습니다. 같은 내용을 한글로만(기술 용어는 영어 허용) 다시 작성하세요.'),
        ]));
        if (retry) data = retry;
    }
    return data;
}

// ── 파일 요약 ────────────────────────────────────────────

// 코드 이름처럼 생긴 단어인지 (camelCase, snake_case, 점/괄호 포함). 일반 영어 단어는 해당하지 않습니다.
const looksLikeCodeName = (word) => /^[A-Za-z_$][\w$.]*(\(\))?$/.test(word) && /[a-z][A-Z]|_|\.|\(\)|^[A-Z][a-z]+[A-Z]/.test(word);

/**
 * 모델이 언급한 코드 이름이 실제 파일에 없으면 그 항목을 뺍니다. (지어낸 함수 이름 방지)
 * keywords는 단어 단위로, side_effects와 notes는 백틱(`)으로 감싼 이름 기준으로 검사합니다.
 */
function dropInventedNames(summary, text, rel) {
    const haystack = `${rel}\n${text}`;
    const exists = (name) => haystack.includes(name.replace(/\(\)$/, ''));
    const backticked = (s) => [...s.matchAll(/`([^`]+)`/g)].map(m => m[1]).filter(looksLikeCodeName);

    return {
        ...summary,
        keywords: summary.keywords.filter(k => !looksLikeCodeName(k.trim()) || exists(k.trim())),
        side_effects: summary.side_effects.filter(s => backticked(s).every(exists)),
        notes: summary.notes.filter(s => backticked(s).every(exists)),
    };
}

function describeFacts(facts) {
    const symbols = facts.symbols.map(s => `${s.name}(${s.kind}, ${s.line}줄)`).join(', ');
    return [
        `줄 수: ${facts.lines}`,
        `선언: ${symbols || '없음 (추출 미지원 언어이거나 최상위 선언 없음)'}`,
        `가져오는 레포 안 파일: ${facts.imports.join(', ') || '없음'}`,
        `외부 패키지: ${facts.packages.join(', ') || '없음'}`,
    ].join('\n');
}

/**
 * @returns {Promise<{role: string, side_effects: string[], keywords: string[], notes: string[]}>}
 */
export async function summarizeFile(rel, text, facts) {
    const truncated = text.length > INDEX_FILE_MAX_CHARS;
    const code = truncated ? text.slice(0, INDEX_FILE_MAX_CHARS) : text;
    const user = `[경로]\n${rel}\n\n[코드에서 추출한 정보]\n${describeFacts(facts)}\n\n[원본 코드${truncated ? ` (앞부분 ${INDEX_FILE_MAX_CHARS}자만)` : ''}]\n${code}`;

    const raw = await invokeJson(INDEX_FILE_PROMPT, user, INDEX_FILE_SCHEMA);
    const summary = dropInventedNames({
        role: String(raw.role || '').trim(),
        side_effects: (raw.side_effects || []).map(String),
        keywords: [...new Set((raw.keywords || []).map(String))],
        notes: (raw.notes || []).map(String),
    }, text, rel);

    if (truncated) summary.notes.push(`파일이 커서 앞부분 ${INDEX_FILE_MAX_CHARS}자만 보고 요약함`);
    return summary;
}

// ── 디렉터리 요약 ────────────────────────────────────────

/**
 * @param {string} rel 폴더 경로
 * @param {{name: string, type: 'file'|'dir', role: string|null}[]} children
 * @returns {Promise<{role: string, keywords: string[]}>}
 */
export async function summarizeDir(rel, children) {
    const list = children.map(c => `- ${c.name}${c.type === 'dir' ? '/' : ''}: ${c.role || '(요약 없음)'}`).join('\n');
    const raw = await invokeJson(INDEX_DIR_PROMPT, `[폴더]\n${rel}/\n\n[안에 있는 것]\n${list}`, INDEX_DIR_SCHEMA);
    return { role: String(raw.role || '').trim(), keywords: [...new Set((raw.keywords || []).map(String))] };
}

// ── 레포 개요 ────────────────────────────────────────────

/**
 * 개요는 한 번만 호출하므로 추론을 켠 위키 작성용 모델(wikiLlm)을 씁니다.
 * @param {{name: string, type: 'file'|'dir', role: string|null}[]} topLevel 최상위 항목
 * @param {{name: string, text: string}[]} extras package.json, Cargo.toml, README 같은 참고 파일
 */
export async function writeOverviewText(repoName, topLevel, extras) {
    const list = topLevel.map(c => `- ${c.name}${c.type === 'dir' ? '/' : ''}: ${c.role || '(요약 없음)'}`).join('\n');
    const extraText = extras.map(e => `[${e.name}]\n${e.text}`).join('\n\n');
    const user = `[레포 이름]\n${repoName}\n\n[최상위 항목]\n${list}${extraText ? `\n\n${extraText}` : ''}`;

    let output;
    try {
        output = (await wikiLlm.invoke([new SystemMessage(INDEX_OVERVIEW_PROMPT), new HumanMessage(user)])).content.trim();
    } catch (err) {
        if (isConnectionError(err)) throw new ModelUnavailableError(err.message);
        throw err;
    }
    // 추론 모델이 양식 앞에 군말을 붙이는 경우 첫 제목부터 잘라 씁니다.
    const start = output.indexOf('## ');
    return start > 0 ? output.slice(start) : output;
}
