import { ChatOpenAI } from '@langchain/openai';
import { LLM_URL, LLM_MODEL, LLM_MAX_TOKENS, INDEX_MAX_TOKENS } from '../config/env.js';
import { NO_HANJA_KANA_GRAMMAR } from './grammar.js';

const base = {
    apiKey: 'dummy',
    configuration: { baseURL: LLM_URL },
    model: LLM_MODEL,
    temperature: 0.2,
    maxTokens: LLM_MAX_TOKENS,
};

// llama-server 하나가 채팅, 문서 정제, 위키 가치 평가를 모두 담당합니다.
// 채팅과 에이전트용. 문법을 걸지 않습니다. (도구 호출과 문법은 함께 쓸 수 없고, 채팅은 어떤 언어로든 답할 수 있어야 합니다)
export const llm = new ChatOpenAI(base);

// 위키 문서 작성용. 문법으로 한자와 일본어 문자를 아예 고르지 못하게 막습니다. (llama-server의 grammar 필드)
export const wikiLlm = new ChatOpenAI({ ...base, modelKwargs: { grammar: NO_HANJA_KANA_GRAMMAR } });

// 코드 인덱서의 파일/디렉터리 요약용. 파일 수가 많으므로 추론을 끄고 출력을 짧게 제한합니다.
// (llama-server는 chat_template_kwargs.enable_thinking=false 로 추론을 끕니다. reasoning_budget은 효과 없음)
// 출력 형식은 요약 종류마다 다른 문법으로 강제하므로, 문법을 받아 모델을 만듭니다.
export const createIndexLlm = (grammar) => new ChatOpenAI({
    ...base,
    maxTokens: INDEX_MAX_TOKENS,
    modelKwargs: { chat_template_kwargs: { enable_thinking: false }, grammar },
});
