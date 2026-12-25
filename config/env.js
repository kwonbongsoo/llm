import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

// 어느 폴더에서 실행되든(인덱서는 다른 레포에서 실행됩니다) 이 프로젝트의 .env를 읽고,
// 상대 경로는 이 프로젝트 폴더 기준으로 해석합니다.
export const PROJECT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(PROJECT_ROOT, '.env'), quiet: true });

// 하드코딩된 기본값 제거. 값이 없으면 빈 문자열('') 할당
export const PORT = process.env.PORT || '';
export const OBSIDIAN_BASE = process.env.OBSIDIAN_BASE_PATH ? path.resolve(PROJECT_ROOT, process.env.OBSIDIAN_BASE_PATH) : '';

// LLM 서버 (llama-server, OpenAI 호환 API)
export const LLM_URL = process.env.LLM_BASE_URL || '';
export const LLM_MODEL = process.env.LLM_MODEL || '';

// 선택 설정 (없으면 아래 기본값 사용)
export const LLM_MAX_TOKENS = Number(process.env.LLM_MAX_TOKENS) || 8192;       // 응답 1회 최대 토큰 (추론 토큰 포함)
export const WIKI_AUTO_SAVE = process.env.WIKI_AUTO_SAVE === 'true';            // 채팅 대화 자동 위키 저장 여부
export const MAX_HISTORY_CHARS = Number(process.env.MAX_HISTORY_CHARS) || 120000; // 모델에 넘길 이전 대화 최대 글자 수
export const MAX_AGENT_STEPS = Number(process.env.MAX_AGENT_STEPS) || 6;        // 에이전트 도구 사용 반복 한도

// 세션 단위 위키 정리 설정
export const SESSION_IDLE_MINUTES = Number(process.env.SESSION_IDLE_MINUTES) || 30;   // 이 시간 동안 세션에 변화가 없으면 정리
export const SESSION_CHUNK_CHARS = Number(process.env.SESSION_CHUNK_CHARS) || 120000; // 모델에 한 번에 넘길 대화 최대 글자 수 (넘으면 구간 분할)
export const SESSION_MIN_CHARS = Number(process.env.SESSION_MIN_CHARS) || 400;        // 새 답변이 이보다 적으면 정리하지 않고 다음으로 미룸

// 옵시디언 하위 폴더 경로 동적 생성
export const DIR_RAW = OBSIDIAN_BASE ? path.join(OBSIDIAN_BASE, '1_Raw_Inbox') : '';
export const DIR_WIKI = OBSIDIAN_BASE ? path.join(OBSIDIAN_BASE, '2_Wiki_Auto') : '';
export const DIR_ARCHIVE = OBSIDIAN_BASE ? path.join(OBSIDIAN_BASE, '3_Raw_Archive') : '';

export const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';

// 코드 인덱서 설정
export const INDEX_FILE_MAX_CHARS = Number(process.env.INDEX_FILE_MAX_CHARS) || 200000; // 넘으면 앞부분만 요약
export const INDEX_MAX_TOKENS = Number(process.env.INDEX_MAX_TOKENS) || 600;            // 요약 1회 최대 출력 토큰
export const INDEX_REFRESH_MINUTES = Number(process.env.INDEX_REFRESH_MINUTES || 10);       // 등록된 레포의 밀린 요약을 확인하는 간격 (0이면 끔)
export const INDEX_REFRESH_MAX_FILES = Number(process.env.INDEX_REFRESH_MAX_FILES || 100);  // 밀린 파일이 이보다 많으면 자동으로 요약하지 않음
export const INDEX_PROMPT_VERSION = process.env.INDEX_PROMPT_VERSION || 'v3';           // 바꾸면 전체 재요약 대상 (v2: 키워드에 심볼 이름 대신 동의어, v3: 문법으로 한자와 일본어 차단)
