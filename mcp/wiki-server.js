// 위키 검색 + 코드 인덱스 조회 MCP 서버 (stdio)
// MCP를 지원하는 에이전트(Claude Code, Codex 등)가 2_Wiki_Auto에 쌓인 문서를 검색하고 읽을 수 있게 합니다.
// save_to_wiki 는 훅이나 세션 기록이 없는 도구에서도 내용을 위키에 넣을 수 있게 하는 입력 경로입니다.
// 코드 인덱스(<repo>/.index/) 조회 툴은 code-index.js에 있습니다.
// 위키 서버(3000)나 모델 서버(8080)가 꺼져 있어도 동작합니다. 폴더의 파일을 직접 읽습니다.
//
// 토큰을 아끼기 위해 두 단계로 나눕니다.
//   1) search_wiki : 제목, 태그, 핵심 요약만 돌려줍니다.
//   2) read_wiki   : 고른 문서의 정리본을 돌려줍니다. 대화 원문은 요청할 때만 포함합니다.
//
// 주의: stdio 방식이므로 표준 출력에는 프로토콜 메시지 외에 아무것도 쓰면 안 됩니다.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { scoreFields, splitTerms } from './score.js';
import { registerCodeIndexTools } from './code-index.js';

// 어느 폴더에서 실행되든 이 프로젝트의 .env를 읽고, 상대 경로는 프로젝트 기준으로 해석합니다.
const PROJECT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(PROJECT_ROOT, '.env'), quiet: true });
const VAULT_DIR = path.resolve(PROJECT_ROOT, process.env.OBSIDIAN_BASE_PATH || './Obsidian_Vault');
const WIKI_DIR = path.join(VAULT_DIR, '2_Wiki_Auto');
const INBOX_DIR = path.join(VAULT_DIR, '1_Raw_Inbox');

const ORIGINAL_MARKER = /\n---\s*\n+## 원문\s*\n/g;
const SUMMARY_MAX_CHARS = 300;

// 문서 하나를 제목, 태그, 날짜, 핵심 요약, 정리본, 원문으로 나눕니다.
function parseDoc(fileName) {
    const raw = fs.readFileSync(path.join(WIKI_DIR, fileName), 'utf-8');
    // 원문 구분선은 서버가 문서 맨 끝에 붙이므로, 마지막으로 나오는 것을 기준으로 나눕니다.
    const marker = [...raw.matchAll(ORIGINAL_MARKER)].at(-1);
    const body = marker ? raw.slice(0, marker.index) : raw;
    const original = marker ? raw.slice(marker.index + marker[0].length) : '';

    const frontmatter = body.match(/^---\s*\n([\s\S]*?)\n---/)?.[1] || '';
    const tags = frontmatter.match(/^tags:\s*\[?(.*?)\]?\s*$/m)?.[1] || '';
    const date = frontmatter.match(/^date:\s*(.+)$/m)?.[1]?.trim() || '';
    const source = frontmatter.match(/^source:\s*(.+)$/m)?.[1]?.trim().replace(/^"(.*)"$/, '$1') || ''; // 이전에 만든 문서에는 없습니다.
    const title = body.match(/^# (.+)$/m)?.[1]?.trim() || path.parse(fileName).name;
    const summary = body.match(/## 핵심 요약\s*\n([\s\S]*?)(?=\n## |$)/)?.[1]?.trim() || '';

    return { fileName, title, tags, date, source, summary, body: body.trim(), original: original.trim() };
}

function listDocs() {
    if (!fs.existsSync(WIKI_DIR)) return [];
    return fs.readdirSync(WIKI_DIR)
        .filter(name => name.endsWith('.md'))
        .map(name => { try { return parseDoc(name); } catch { return null; } })
        .filter(Boolean);
}

// 검색어를 공백으로 나눠, 제목 > 태그 > 핵심 요약 > 본문 > 원문 순으로 가중치를 줘서 점수를 매깁니다.
function scoreDoc(doc, terms) {
    return scoreFields([
        [doc.title.toLowerCase(), 8],
        [doc.tags.toLowerCase(), 5],
        [doc.source.toLowerCase(), 5],
        [doc.summary.toLowerCase(), 3],
        [doc.body.toLowerCase(), 1],
        [doc.original.toLowerCase(), 0.5],
    ], terms);
}

const textResult = (text) => ({ content: [{ type: 'text', text }] });

const server = new McpServer({ name: 'local-wiki', version: '1.0.0' });

server.registerTool(
    'search_wiki',
    {
        title: '개인 위키 검색',
        description: '사용자의 개인 위키(과거 AI 대화를 정리한 문서와 메모 정리본)를 검색합니다. '
            + '사용자가 "저번에", "예전에 어떻게 했지", "전에 정리한 거"처럼 과거에 한 작업, 설정 방법, 결정 이유를 물을 때 먼저 사용하세요. '
            + '제목, 태그, 핵심 요약만 돌려주므로, 자세한 내용이 필요하면 결과의 file 값으로 read_wiki를 호출하세요.',
        inputSchema: {
            query: z.string().describe('검색어. 공백으로 구분한 핵심 단어 몇 개 (예: "llama-server 컨텍스트 설정"). 기술 용어는 문서에 쓰였을 표기 그대로 넣으세요.'),
            limit: z.number().int().min(1).max(20).optional().describe('돌려줄 문서 수 (기본 5)'),
            source: z.string().optional().describe('이 도구에서 나온 문서만 찾습니다 (예: "Codex", "Claude Code", "메모"). 사용자가 도구를 지정했을 때만 넣으세요.'),
        },
    },
    async ({ query, limit = 5, source }) => {
        const terms = splitTerms(query);
        const wanted = (source || '').trim().toLowerCase();
        const docs = listDocs().filter(doc => !wanted || doc.source.toLowerCase().includes(wanted));
        if (terms.length === 0) return textResult('검색어가 비어 있습니다.');

        const results = docs
            .map(doc => ({ doc, score: scoreDoc(doc, terms) }))
            .filter(r => r.score > 0)
            .sort((a, b) => b.score - a.score || b.doc.date.localeCompare(a.doc.date))
            .slice(0, limit);

        if (results.length === 0) return textResult(`"${query}"에 해당하는 문서가 없습니다. (전체 문서 ${docs.length}개)`);

        const lines = results.map(({ doc }, i) => {
            const summary = doc.summary.length > SUMMARY_MAX_CHARS ? `${doc.summary.slice(0, SUMMARY_MAX_CHARS)}...` : doc.summary;
            return `${i + 1}. ${doc.title}\n   file: ${doc.fileName}\n   date: ${doc.date} / tags: ${doc.tags}${doc.source ? ` / source: ${doc.source}` : ''}\n   요약: ${summary.replace(/\n+/g, ' ')}`;
        });
        return textResult(`검색 결과 ${results.length}개 (전체 문서 ${docs.length}개)\n\n${lines.join('\n\n')}`);
    }
);

server.registerTool(
    'read_wiki',
    {
        title: '개인 위키 문서 읽기',
        description: 'search_wiki 결과의 file 값으로 위키 문서 하나를 읽습니다. 기본은 정리본만 돌려줍니다. '
            + '정리본은 로컬 모델이 요약한 것이라 설정값이나 코드가 원문과 다를 수 있으니, 정확한 값이 필요하면 include_original을 true로 해서 대화 원문을 확인하세요.',
        inputSchema: {
            file: z.string().describe('search_wiki 결과에 나온 file 값 (파일 이름)'),
            include_original: z.boolean().optional().describe('대화 원문까지 포함할지 여부 (기본 false). 원문은 길 수 있습니다.'),
        },
    },
    async ({ file, include_original = false }) => {
        const fileName = path.basename(file); // 위키 폴더 밖의 파일은 읽지 않습니다.
        if (!fileName.endsWith('.md') || !fs.existsSync(path.join(WIKI_DIR, fileName))) {
            return { ...textResult(`문서를 찾을 수 없습니다: ${file}`), isError: true };
        }

        const doc = parseDoc(fileName);
        if (!include_original || !doc.original) return textResult(doc.body);
        return textResult(`${doc.body}\n\n---\n\n## 원문\n\n${doc.original}`);
    }
);

server.registerTool(
    'save_to_wiki',
    {
        title: '개인 위키에 저장',
        description: '내용을 사용자의 개인 위키에 넣습니다. 사용자가 "이거 위키에 저장해줘", "기억해둬"처럼 저장을 직접 요청했을 때만 사용하세요. '
            + '받은 내용은 원본 폴더에 파일로 저장되고, 위키 서버가 켜져 있을 때 로컬 모델이 문서로 정리합니다. 그래서 저장 직후에는 search_wiki에 나오지 않습니다. '
            + '대화에서 확인된 내용만 적고, 코드와 설정값, 명령어는 원문 그대로 넣으세요.',
        inputSchema: {
            title: z.string().describe('문서 제목이 될 한 줄 (예: "llama-server 컨텍스트 크기 설정")'),
            content: z.string().describe('저장할 내용. 마크다운으로 작성합니다.'),
            source: z.string().optional().describe('출처 표시 (예: "Codex", "Grok"). 생략할 수 있습니다.'),
        },
    },
    async ({ title, content, source }) => {
        if (!content.trim()) return { ...textResult('저장할 내용이 비어 있습니다.'), isError: true };

        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
        const slug = title.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^[._]+|_+$/g, '').slice(0, 40) || 'note';
        const fileName = `${stamp}-${slug}.md`;
        const header = `# ${title.trim()}\n\n${source ? `출처: ${source.trim()}\n\n` : ''}`;

        fs.mkdirSync(INBOX_DIR, { recursive: true });
        fs.writeFileSync(path.join(INBOX_DIR, fileName), `${header}${content.trim()}\n`, 'utf-8');
        return textResult(`원본 폴더에 저장했습니다: ${fileName}. 위키 서버가 켜져 있으면 곧 문서로 정리되고, 꺼져 있으면 다음에 켤 때 정리됩니다.`);
    }
);

// 코드 인덱스 조회 툴 (get_overview, get_dir_summary, get_file_summary, search_index)
registerCodeIndexTools(server);

await server.connect(new StdioServerTransport());
