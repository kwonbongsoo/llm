import { GITHUB_TOKEN } from '../config/env.js';

const getHeaders = () => {
    const headers = {
        'Accept': 'application/vnd.github.v3+json',
        'User-Agent': 'NodeJS-AI-Agent-Proxy' // 깃허브 API는 User-Agent가 없으면 요청을 거부합니다.
    };

    // 환경 변수에서 토큰을 가져와 적용 (비공개 레포 접근 및 호출 횟수 증가용)
    const token = GITHUB_TOKEN || process.env.GITHUB_TOKEN || '';
    if (token) {
        headers['Authorization'] = `token ${token}`;
    }
    return headers;
};

/**
 * 1. 깃허브 레포지토리 검색 (나침반 역할)
 * @param {string} query - 검색할 키워드
 */
export async function searchGithubRepositories(query) {
    console.log(`[GithubService] 🔍 검색 중: ${query}`);
    try {
        // 별(Star)이 많은 순으로 상위 3개만 가져옵니다.
        const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=3`;
        const response = await fetch(url, { headers: getHeaders() });

        if (!response.ok) throw new Error(`API 통신 에러: ${response.status}`);
        const data = await response.json();

        // LLM이 이해하기 쉽게 꼭 필요한 핵심 정보만 정제해서 반환
        return data.items.map(repo => ({
            fullName: repo.full_name,     // 예: "facebook/react"
            description: repo.description,
            stars: repo.stargazers_count,
            url: repo.html_url
        }));
    } catch (error) {
        console.error(`[GithubService] 검색 실패: ${error.message}`);
        return { error: `검색 실패: ${error.message}` };
    }
}

/**
 * 2. 특정 레포지토리의 README 가져오기 (눈 역할)
 * @param {string} repoFullName - 'owner/repo' 형식의 이름
 */
export async function getGithubRepoReadme(repoFullName) {
    console.log(`[GithubService] 📄 문서 읽는 중: ${repoFullName}`);
    try {
        const headers = getHeaders();
        // 💡 팁: Accept 헤더를 이렇게 바꾸면 깃허브가 복잡한 JSON 대신 순수 마크다운(Raw) 텍스트를 바로 줍니다.
        headers['Accept'] = 'application/vnd.github.v3.raw';

        const url = `https://api.github.com/repos/${repoFullName}/readme`;
        const response = await fetch(url, { headers });

        if (!response.ok) throw new Error(`README를 찾을 수 없거나 에러: ${response.status}`);

        const rawMarkdown = await response.text();

        // Qwen의 컨텍스트 한도를 고려해 최대 15,000자(필요시 조정)로 자름
        return rawMarkdown.substring(0, 15000);
    } catch (error) {
        console.error(`[GithubService] 문서 읽기 실패: ${error.message}`);
        return `문서 읽기 실패: ${error.message}`;
    }
}