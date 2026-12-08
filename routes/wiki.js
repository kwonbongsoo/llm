import express from 'express';
import { evaluateAndSaveWiki } from '../services/wikiMaker.js';
import { notifySessionActivity } from '../services/sessionWiki.js';

const router = express.Router();

// Claude Code 훅이 "이 세션에 새 대화가 생겼다"고 알리는 엔드포인트.
// 대화 내용은 받지 않고 기록 파일 위치만 받습니다. 정리는 세션이 한동안 조용해진 뒤(또는 종료 시) 진행합니다.
router.post('/session-activity', (req, res) => {
    const { session_id, transcript_path, cwd, ended } = req.body ?? {};

    if (typeof session_id !== 'string' || typeof transcript_path !== 'string' || !session_id || !transcript_path) {
        return res.status(400).json({ error: { message: 'session_id와 transcript_path가 필요합니다.' } });
    }

    res.status(202).json({ status: 'accepted' });
    notifySessionActivity({ sessionId: session_id, transcriptPath: transcript_path, cwd, ended: ended === true });
});

// 대화 한 쌍을 직접 넘겨 위키 저장 가치를 평가받는 엔드포인트.
// 접수 즉시 202로 응답하고, 평가와 저장은 백그라운드에서 진행합니다.
router.post('/evaluate', (req, res) => {
    const { question, answer, source } = req.body ?? {};

    if (typeof question !== 'string' || typeof answer !== 'string' || !question.trim() || !answer.trim()) {
        return res.status(400).json({ error: { message: 'question과 answer는 비어 있지 않은 문자열이어야 합니다.' } });
    }

    res.status(202).json({ status: 'accepted' });

    console.log(`[위키 평가 요청] 출처: ${source || '알 수 없음'} / ${question.slice(0, 50).replace(/\n/g, ' ')} ...`);
    evaluateAndSaveWiki(question, answer); // 내부에서 에러를 잡으므로 서버에 영향을 주지 않습니다.
});

export default router;
