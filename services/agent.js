import { SystemMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';

import { llm } from './llm.js';
import { searchGithubRepositories, getGithubRepoReadme } from './github.js';
import { SYSTEM_PROMPT } from '../config/prompts.js';
import { MAX_AGENT_STEPS } from '../config/env.js';

// 1. 도구(Tools) 정의
const githubTools = [
    tool(
        async ({ query }) => JSON.stringify(await searchGithubRepositories(query), null, 2),
        {
            name: 'search_github',
            description: '깃허브에서 관련된 코드나 프로젝트를 검색할 때 사용합니다. 키워드를 영어로 입력하세요.',
            schema: {
                type: 'object',
                properties: { query: { type: 'string', description: '영어 검색 키워드' } },
                required: ['query'],
            },
        }
    ),
    tool(
        async ({ repo }) => await getGithubRepoReadme(repo),
        {
            name: 'read_github_readme',
            description: 'search_github 도구를 통해 얻은 레포지토리의 상세 내용(코드, 사용법)을 읽을 때 사용합니다.',
            schema: {
                type: 'object',
                properties: { repo: { type: 'string', description: "'owner/repo' 형식의 레포지토리 이름" } },
                required: ['repo'],
            },
        }
    ),
];

const toolsByName = Object.fromEntries(githubTools.map(t => [t.name, t]));
const llmWithTools = llm.bindTools(githubTools);

const AGENT_SYSTEM_PROMPT = SYSTEM_PROMPT
    + '\n\n추가 지시사항: 모르는 정보나 코드가 필요하면 깃허브 검색 도구를 적극적으로 활용하여 찾아보고 답변하세요.';

// 도구 하나 실행. 실패해도 에이전트가 멈추지 않도록 에러를 도구 결과로 돌려줍니다.
async function runTool(call) {
    const target = toolsByName[call.name];
    if (!target) return new ToolMessage({ tool_call_id: call.id, content: `알 수 없는 도구: ${call.name}` });
    try {
        return await target.invoke(call);
    } catch (err) {
        return new ToolMessage({ tool_call_id: call.id, content: `도구 실행 실패: ${err.message}` });
    }
}

/**
 * 2. 깃허브 에이전트 실행 (스트리밍)
 * 모델이 도구를 요청하면 실행해서 결과를 돌려주고, 최종 답변이 나올 때까지 반복합니다.
 * @yields {{type: 'text', content: string} | {type: 'tool', name: string}}
 */
export async function* runGithubAgent(input, chatHistory = []) {
    const messages = [new SystemMessage(AGENT_SYSTEM_PROMPT), ...chatHistory, new HumanMessage(input)];

    for (let step = 0; step < MAX_AGENT_STEPS; step++) {
        // 마지막 단계에서는 도구를 빼서 반드시 최종 답변을 하게 만듭니다 (무한 루프 방지)
        const model = step === MAX_AGENT_STEPS - 1 ? llm : llmWithTools;

        let aiMessage;
        for await (const chunk of await model.stream(messages)) {
            if (typeof chunk.content === 'string' && chunk.content) yield { type: 'text', content: chunk.content };
            aiMessage = aiMessage ? aiMessage.concat(chunk) : chunk;
        }
        if (!aiMessage) return;
        messages.push(aiMessage);

        const toolCalls = aiMessage.tool_calls ?? [];
        if (toolCalls.length === 0) return;

        for (const call of toolCalls) {
            yield { type: 'tool', name: call.name };
            messages.push(await runTool(call));
        }
    }
}
