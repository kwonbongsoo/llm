// 자동으로 갱신할 레포 목록 (data/index-repos.json). `indexer hook install`이 등록하고 위키 서버가 읽습니다.
import fs from 'fs';
import path from 'path';
import { PROJECT_ROOT } from '../config/env.js';

const file = () => process.env.INDEX_REPOS_FILE || path.join(PROJECT_ROOT, 'data', 'index-repos.json');
const same = (a, b) => path.relative(a, b) === '';

export function listRepos() {
    try {
        const repos = JSON.parse(fs.readFileSync(file(), 'utf-8'));
        return Array.isArray(repos) ? repos : [];
    } catch { return []; }
}

function save(repos) {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), `${JSON.stringify(repos, null, 2)}\n`, 'utf-8');
}

export const registerRepo = (root) => save([...listRepos().filter(r => !same(r, root)), root]);
export const unregisterRepo = (root) => { if (listRepos().some(r => same(r, root))) save(listRepos().filter(r => !same(r, root))); };
