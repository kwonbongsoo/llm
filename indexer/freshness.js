// 인덱스가 지금 코드와 얼마나 어긋나 있는지 확인합니다. (조회 툴이 경고를 붙이는 데 씁니다)
// 매번 모든 파일을 해시하면 느리므로, 마지막 facts 추출 뒤에 수정된 파일만 해시로 비교합니다.
// 수정 시각이 옛날 그대로인 채 내용만 바뀐 파일은 놓칠 수 있습니다. (get_file_summary는 항상 해시로 확인합니다)
import fs from 'fs';
import path from 'path';
import { listTrackedFiles, readIndexable } from './collect.js';
import * as store from './store.js';

const CLOCK_MARGIN_MS = 2000; // 파일 시스템의 시각 단위 차이를 감안한 여유

/**
 * @returns {{ changed: string[], added: string[], removed: string[] }}
 */
export function checkFreshness(root, list = store.readSearchList(root)) {
    const meta = store.readMeta(root);
    // facts_at이 없는 옛 인덱스는 마지막으로 끝난 실행의 시작 시각을 씁니다. 그것도 없으면 전부 비교합니다.
    const factsAt = Date.parse(meta.facts_at ?? (meta.status === 'done' ? meta.started_at : '') ?? '');
    const since = Number.isNaN(factsAt) ? -Infinity : factsAt - CLOCK_MARGIN_MS;
    const result = { changed: [], added: [], removed: [] };
    const indexed = new Set();

    for (const entry of list) {
        if (entry.type !== 'file') continue;
        indexed.add(entry.path);
        const abs = path.join(root, entry.path);
        try {
            if (fs.statSync(abs).mtimeMs < since) continue;
            const hash = entry.hash ?? store.readFileRecord(root, entry.path)?.hash;
            if (store.hashContent(fs.readFileSync(abs)) !== hash) result.changed.push(entry.path);
        } catch {
            result.removed.push(entry.path);
        }
    }

    try {
        const { exclude } = store.readConfig(root);
        for (const rel of listTrackedFiles(root, Array.isArray(exclude) ? exclude : [])) {
            if (!indexed.has(rel) && readIndexable(root, rel)?.buffer) result.added.push(rel);
        }
    } catch { /* git을 쓸 수 없으면 새 파일은 확인하지 않습니다 */ }
    return result;
}
