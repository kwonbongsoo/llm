// 인덱싱 대상 파일 수집
// git이 추적하는 파일만 대상으로 합니다. .gitignore가 자동으로 적용되므로
// node_modules, 빌드 결과물 같은 것은 따로 처리하지 않아도 됩니다.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { hashContent, INDEX_DIR_NAME } from './store.js';

const MAX_FILE_BYTES = 1024 * 1024; // 1MB가 넘는 파일은 생성된 파일로 보고 제외

// 추적은 되지만 요약할 가치가 없는 파일
const DEFAULT_EXCLUDE = [
    `${INDEX_DIR_NAME}/**`,
    '**/package-lock.json', '**/yarn.lock', '**/pnpm-lock.yaml', '**/bun.lockb', '**/Cargo.lock', '**/*.lock',
    '**/*.min.js', '**/*.min.css', '**/*.map',
    '**/*.snap',
];

/**
 * 간단한 glob을 정규식으로 바꿉니다. 지원: ** (여러 단계 폴더), * (한 단계 안), ?
 * 슬래시가 없는 패턴(예: "*.log")은 어느 폴더에 있든 파일 이름으로 맞춥니다.
 */
export function globToRegExp(glob) {
    const pattern = glob.includes('/') ? glob.replace(/^\/+/, '') : `**/${glob}`;
    let re = '';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '*' && pattern[i + 1] === '*') {
            // "**/" 는 0개 이상의 폴더, 끝의 "**" 는 나머지 전부
            if (pattern[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
        } else if (c === '*') re += '[^/]*';
        else if (c === '?') re += '[^/]';
        else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^${re}$`, 'i');
}

const isBinary = (buffer) => buffer.subarray(0, 8000).includes(0);

/**
 * @param {string} root 레포 루트
 * @param {string[]} extraExclude .index/config.json 의 exclude
 * @returns {{ files: {path: string, hash: string, text: string}[], skipped: {path: string, reason: string}[] }}
 */
export function collectFiles(root, extraExclude = []) {
    let output;
    try {
        output = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024 });
    } catch {
        throw new Error(`git 저장소가 아니거나 git을 실행할 수 없습니다: ${root}`);
    }

    const excludes = [...DEFAULT_EXCLUDE, ...extraExclude].map(globToRegExp);
    const files = [];
    const skipped = [];

    for (const rel of output.split('\0').filter(Boolean)) {
        if (excludes.some(re => re.test(rel))) continue;

        const abs = path.join(root, rel);
        let stat;
        try { stat = fs.statSync(abs); } catch { continue; } // 삭제했지만 아직 커밋 전인 파일
        if (!stat.isFile()) continue;
        if (stat.size > MAX_FILE_BYTES) {
            // 바이너리는 조용히 빼고, 큰 텍스트 파일만 제외 목록에 알립니다.
            const head = Buffer.alloc(8000);
            const fd = fs.openSync(abs, 'r');
            try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
            if (!isBinary(head)) skipped.push({ path: rel, reason: '1MB 초과' });
            continue;
        }

        const buffer = fs.readFileSync(abs);
        if (isBinary(buffer)) continue;

        files.push({ path: rel, hash: hashContent(buffer), text: buffer.toString('utf-8') });
    }

    return { files, skipped };
}
