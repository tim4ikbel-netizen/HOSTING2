const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_INDEX = path.join(__dirname, 'public', 'index.html');
const ROOM_TTL_MS = 6 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;

const rooms = new Map();

function genId() {
    return 'p_' + Math.random().toString(36).slice(2, 10);
}

function genPin() {
    let pin;
    do {
        pin = String(Math.floor(100000 + Math.random() * 900000));
    } while (rooms.has(pin));
    return pin;
}

function sanitizeName(rawName, fallback) {
    if (typeof rawName !== 'string') return fallback;
    const cleaned = rawName.trim().replace(/\s+/g, ' ').slice(0, 24);
    return cleaned || fallback;
}

function toSafeNumber(value, fallback = 0) {
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
}

function getRankedRoom(room) {
    const sortedPlayers = [...room.players].sort((a, b) => {
        if ((b.score || 0) !== (a.score || 0)) return (b.score || 0) - (a.score || 0);
        if ((b.correctCount || 0) !== (a.correctCount || 0)) return (b.correctCount || 0) - (a.correctCount || 0);
        if ((b.answeredCount || 0) !== (a.answeredCount || 0)) return (b.answeredCount || 0) - (a.answeredCount || 0);
        if (Boolean(a.finished) !== Boolean(b.finished)) return a.finished ? -1 : 1;
        if (a.finishedAt && b.finishedAt) return a.finishedAt - b.finishedAt;
        return 0;
    });

    return {
        ...room,
        players: sortedPlayers
    };
}

function sendJson(res, status, data) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify(data));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let raw = '';
        let aborted = false;

        req.on('data', chunk => {
            if (aborted) return;
            raw += chunk;
            if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) {
                aborted = true;
                reject(new Error('PAYLOAD_TOO_LARGE'));
                req.destroy();
            }
        });

        req.on('end', () => {
            if (aborted) return;
            if (!raw.trim()) return resolve({});
            try {
                resolve(JSON.parse(raw));
            } catch {
                reject(new Error('INVALID_JSON'));
            }
        });

        req.on('error', err => {
            if (!aborted) reject(err);
        });
    });
}

function serveIndexHtml(res) {
    fs.readFile(PUBLIC_INDEX, 'utf8', (err, content) => {
        if (err) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Error loading public/index.html');
        }
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache'
        });
        res.end(content);
    });
}

const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const urlPath = (req.url || '/').split('?')[0];

    if (method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
        return serveIndexHtml(res);
    }

    if (method === 'GET' && urlPath === '/api/health') {
        return sendJson(res, 200, {
            ok: true,
            activeRooms: rooms.size,
            uptimeSec: Math.floor(process.uptime())
        });
    }

    try {
        if (method === 'POST' && urlPath === '/api/rooms') {
            const body = await readBody(req);
            const pin = genPin();
            const playerId = genId();
            const hostIsPlaying = body.hostIsPlaying !== false;
            const questionIds = Array.isArray(body.questionIds)
                ? body.questionIds.filter(id => typeof id === 'string' || typeof id === 'number').slice(0, 200)
                : [];
            const totalQuestions = questionIds.length || 10;

            const room = {
                pin,
                status: 'lobby',
                questionIds,
                totalQuestions,
                createdAt: Date.now(),
                startedAt: null,
                players: [
                    {
                        id: playerId,
                        name: sanitizeName(body.hostName, 'Host'),
                        isHost: true,
                        isBot: false,
                        isParticipant: hostIsPlaying,
                        answeredCount: 0,
                        totalQuestions,
                        correctCount: 0,
                        score: 0,
                        finished: false,
                        finishedAt: null
                    }
                ]
            };

            rooms.set(pin, room);
            return sendJson(res, 200, { room: getRankedRoom(room), playerId });
        }

        const match = urlPath.match(/^\/api\/rooms\/(\d{6})(?:\/(join|start|progress|bots))?$/);
        if (match) {
            const pin = match[1];
            const action = match[2];
            const room = rooms.get(pin);

            if (!room) {
                return sendJson(res, 404, { error: 'Группа с таким PIN не найдена.' });
            }

            if (method === 'GET' && !action) {
                return sendJson(res, 200, getRankedRoom(room));
            }

            if (method === 'POST' && action === 'join') {
                if (room.status !== 'lobby') {
                    return sendJson(res, 400, { error: 'Квиз в этой группе уже запущен.' });
                }

                const body = await readBody(req);
                const playerId = genId();
                const totalQuestions = room.totalQuestions || room.questionIds.length || 10;
                const player = {
                    id: playerId,
                    name: sanitizeName(body.playerName, 'Player'),
                    isHost: false,
                    isBot: false,
                    isParticipant: true,
                    answeredCount: 0,
                    totalQuestions,
                    correctCount: 0,
                    score: 0,
                    finished: false,
                    finishedAt: null
                };

                room.players.push(player);
                return sendJson(res, 200, { room: getRankedRoom(room), playerId });
            }

            if (method === 'POST' && action === 'bots') {
                const demoBots = ['Alex (Bot)', 'Maria (Bot)', 'Dima (Bot)'];
                const maxQuestions = room.totalQuestions || room.questionIds.length || 10;

                for (const botName of demoBots) {
                    const exists = room.players.some(p => p.name === botName);
                    if (!exists) {
                        const minCorrect = Math.min(maxQuestions, Math.max(1, Math.floor(maxQuestions * 0.4)));
                        const correctCount = Math.min(
                            maxQuestions,
                            minCorrect + Math.floor(Math.random() * Math.max(1, maxQuestions - minCorrect + 1))
                        );
                        const penalty = Math.random() > 0.5 ? 0.5 : 0;
                        const score = Number(Math.max(0, correctCount - penalty).toFixed(1));

                        room.players.push({
                            id: genId(),
                            name: botName,
                            isHost: false,
                            isBot: true,
                            isParticipant: true,
                            answeredCount: maxQuestions,
                            totalQuestions: maxQuestions,
                            correctCount,
                            score,
                            finished: true,
                            finishedAt: Date.now() + Math.floor(Math.random() * 4000)
                        });
                    }
                }

                return sendJson(res, 200, getRankedRoom(room));
            }

            if (method === 'POST' && action === 'start') {
                if (room.status !== 'started') {
                    room.status = 'started';
                    room.startedAt = Date.now();
                }
                return sendJson(res, 200, getRankedRoom(room));
            }

            if (method === 'POST' && action === 'progress') {
                const body = await readBody(req);
                const player = room.players.find(p => p.id === body.playerId);

                if (!player) {
                    return sendJson(res, 404, { error: 'Игрок не найден в комнате.' });
                }

                const maxQ = Math.max(
                    1,
                    Math.floor(toSafeNumber(body.totalQuestions, player.totalQuestions || room.totalQuestions || 10))
                );
                const nextAnswered = Math.min(
                    maxQ,
                    Math.max(0, Math.floor(toSafeNumber(body.answeredCount, player.answeredCount || 0)))
                );
                const nextCorrect = Math.min(
                    nextAnswered,
                    Math.max(0, Math.floor(toSafeNumber(body.correctCount, player.correctCount || 0)))
                );
                const nextScore = Number(Math.max(0, toSafeNumber(body.score, player.score || 0)).toFixed(2));

                player.totalQuestions = maxQ;
                player.answeredCount = nextAnswered;
                player.correctCount = nextCorrect;
                player.score = nextScore;

                if (body.finished && !player.finished) {
                    player.finished = true;
                    player.finishedAt = Date.now();
                }

                return sendJson(res, 200, getRankedRoom(room));
            }

            return sendJson(res, 405, { error: 'Метод не поддерживается.' });
        }

        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
    } catch (err) {
        if (err && err.message === 'PAYLOAD_TOO_LARGE') {
            return sendJson(res, 413, { error: 'Слишком большой размер запроса.' });
        }
        if (err && err.message === 'INVALID_JSON') {
            return sendJson(res, 400, { error: 'Некорректный JSON в теле запроса.' });
        }
        return sendJson(res, 500, { error: 'Internal server error' });
    }
});

const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - ROOM_TTL_MS;
    for (const [pin, room] of rooms.entries()) {
        if (room.createdAt < cutoff) {
            rooms.delete(pin);
        }
    }
}, CLEANUP_INTERVAL_MS);

cleanupTimer.unref();

function shutdown(signal) {
    console.log(\`Received \${signal}, closing server...\`);
    clearInterval(cleanupTimer);
    server.close(() => {
        process.exit(0);
    });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, () => {
    console.log(\`UK Quiz Server running on http://localhost:\${PORT}\`);
});
