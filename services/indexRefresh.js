// 등록된 레포(indexer hook install)의 밀린 요약을 모델이 쉬고 있을 때 만듭니다.
// 커밋 때는 git 훅이 facts만 갱신하고, 시간이 걸리는 요약은 여기서 맡습니다.
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { PROJECT_ROOT, LLM_URL, INDEX_REFRESH_MINUTES, INDEX_REFRESH_MAX_FILES } from '../config/env.js';
import { listRepos } from '../indexer/registry.js';
import { isLocked, readMeta } from '../indexer/store.js';

const CLI = path.join(PROJECT_ROOT, 'indexer', 'cli.js');
const RETRY_AFTER_MS = 6 * 60 * 60 * 1000; // 돌렸는데도 남은 것이 있으면(계속 실패하는 파일 등) 이만큼 쉽니다

const retryAt = new Map();
let running = false;

/** 자동으로 요약할 레포인지. 양이 많으면(첫 인덱싱 등) GPU를 오래 쓰므로 직접 실행하게 둡니다. */
export function refreshDecision(meta, maxFiles = INDEX_REFRESH_MAX_FILES) {
    const files = meta.pending_summary_count ?? 0;
    if (files > maxFiles) return 'too-many';
    return files > 0 || meta.pending_dir_count > 0 || meta.overview_pending ? 'run' : 'none';
}

// llama-server의 /slots 로 처리 중인 요청이 있는지 봅니다.
async function modelIsIdle() {
    const base = LLM_URL.replace(/\/$/, '');
    try {
        const health = await fetch(`${base}/models`, { signal: AbortSignal.timeout(3000) });
        if (!health.ok) return false;
    } catch { return false; }
    try {
        const res = await fetch(`${base.replace(/\/v1$/, '')}/slots`, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) return true; // /slots 를 지원하지 않는 서버
        const slots = await res.json();
        return !Array.isArray(slots) || !slots.some(s => s.is_processing);
    } catch (err) {
        return err.name !== 'TimeoutError';
    }
}

const runBuild = (root) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'build', root], { stdio: 'ignore', windowsHide: true });
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code ?? 1));
});

export async function refreshOnce() {
    if (running) return;
    running = true;
    try {
        for (const root of listRepos()) {
            if (!fs.existsSync(root) || isLocked(root) || (retryAt.get(root) ?? 0) > Date.now()) continue;
            const meta = readMeta(root);
            const decision = refreshDecision(meta);
            if (decision === 'too-many') {
                console.log(`[코드 인덱스] ${root}: 요약할 파일이 ${meta.pending_summary_count}개라 자동으로 하지 않습니다. indexer build를 직접 실행하세요.`);
                retryAt.set(root, Date.now() + RETRY_AFTER_MS);
            }
            if (decision !== 'run' || !(await modelIsIdle())) continue;

            console.log(`[코드 인덱스] 밀린 요약을 만듭니다: ${root}`);
            const code = await runBuild(root);
            const left = refreshDecision(readMeta(root));
            if (code !== 0 || left !== 'none') retryAt.set(root, Date.now() + RETRY_AFTER_MS);
            console.log(`[코드 인덱스] ${code === 0 && left === 'none' ? '완료' : '남은 것이 있어 6시간 뒤 다시 시도합니다'}: ${root}`);
        }
    } catch (err) {
        console.error(`[코드 인덱스] 자동 갱신 실패: ${err.message}`);
    } finally {
        running = false;
    }
}

export function startIndexRefresh() {
    if (INDEX_REFRESH_MINUTES <= 0) return;
    setInterval(refreshOnce, INDEX_REFRESH_MINUTES * 60 * 1000).unref();
}
