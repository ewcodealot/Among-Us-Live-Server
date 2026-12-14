const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');
const {
    getDistinctPlayerColor,
    isValidPlayerColor
} = require(path.join(__dirname, '../Among-Us-Live-Mobile-System/System/player-colors.js'));

const frontendPath = path.join(__dirname, '../Among-Us-Live-Mobile-System');
const defaultConfig = require(path.join(frontendPath, 'System', 'defaultconfig.json'));
const INACTIVE_PLAYER_GRACE_MS = 3 * 60 * 1000;
const KILL_CHALLENGE_TTL_MS = 60 * 1000;
const PLAYER_ICON_ROTATION_MS = 60 * 1000;
const PLAYER_ICON_OPTIONS = [
    { name: 'Rocket', icon: 'rocket_launch' },
    { name: 'Satellite', icon: 'satellite_alt' },
    { name: 'Earth', icon: 'public' },
    { name: 'Planet', icon: 'planet' },
    { name: 'Star', icon: 'star' },
    { name: 'Moon', icon: 'nightlight' },
    { name: 'Lightning', icon: 'bolt' },
    { name: 'Power', icon: 'power' },
    { name: 'Settings', icon: 'settings' },
    { name: 'Wrench', icon: 'build' },
    { name: 'Tools', icon: 'construction' },
    { name: 'Science', icon: 'science' },
    { name: 'Bio', icon: 'biotech' },
    { name: 'Bug', icon: 'bug_report' },
    { name: 'Eye', icon: 'visibility' },
    { name: 'Fingerprint', icon: 'fingerprint' },
    { name: 'Key', icon: 'key' },
    { name: 'Lock', icon: 'lock' },
    { name: 'Shield', icon: 'shield' },
    { name: 'Warning', icon: 'warning' },
    { name: 'Person', icon: 'person' },
    { name: 'Pet', icon: 'pets' },
    { name: 'Skull', icon: 'skull' },
    { name: 'Ghost', icon: 'visibility_off' },
    { name: 'Medal', icon: 'military_tech' },
    { name: 'Diamond', icon: 'diamond' },
    { name: 'Fire', icon: 'local_fire_department' },
    { name: 'Water', icon: 'water_drop' },
    { name: 'Puzzle', icon: 'extension' },
    { name: 'Dice', icon: 'casino' }
];

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "http://localhost:80", // Replace with your frontend URL
    methods: ["GET", "POST"]
  }
});

// 1. Serve all static files from frontend folder
app.use(express.static(frontendPath));
app.get('/', (req, res) => {
    res.sendFile(path.join(frontendPath, 'index.html'));
});

// 3. Socket.io Real-time Communication
const activeGames = {};

const TIMER_NAMES = ['killCooldown', 'sabotageCooldown', 'discussion', 'voting', 'game', 'sabotage'];

function getTimerSettings(config) {
    const configuredTimers = config.timers || {};
    const legacyDurationFields = {
        killCooldown: 'killCooldownSeconds',
        discussion: 'discussionTimeSeconds',
        voting: 'votingTimeSeconds'
    };
    return TIMER_NAMES.reduce((timers, name) => {
        const defaults = defaultConfig.timers[name];
        const configured = configuredTimers[name] || {};
        timers[name] = { ...defaults, ...configured };
        const legacyDuration = legacyDurationFields[name];
        if (legacyDuration && !('timeSeconds' in configured) &&
            Number.isFinite(config.gameSettings[legacyDuration]) &&
            config.gameSettings[legacyDuration] >= 0) {
            timers[name].timeSeconds = config.gameSettings[legacyDuration];
        }
        return timers;
    }, {});
}

function clearGameTimerTimeout(game, name) {
    clearTimeout(game.timerTimeouts?.[name]);
    if (game.timerTimeouts) game.timerTimeouts[name] = null;
}

function emitTimerState(roomCode, game) {
    const now = Date.now();
    const settings = game.timerSettings;
    const cooldown = (name, until) => ({
        enabled: settings[name].enabled,
        endsAt: settings[name].enabled && until > now ? until : null
    });
    const timerState = {
        serverNow: now,
        killCooldown: cooldown('killCooldown', game.killCooldownUntil),
        sabotageCooldown: cooldown('sabotageCooldown', game.sabotageCooldownUntil),
        discussion: {
            enabled: settings.discussion.enabled,
            endsAt: game.discussionActive && settings.discussion.enabled ? game.discussionEndsAt : null
        },
        voting: {
            enabled: settings.voting.enabled,
            endsAt: game.votingActive && settings.voting.enabled ? game.votingEndsAt : null
        },
        game: {
            enabled: settings.game.enabled,
            paused: game.gameTimerPaused,
            endsAt: settings.game.enabled && !game.gameTimerPaused ? game.gameTimerEndsAt : null,
            remainingMs: game.gameTimerPaused ? game.gameTimerRemainingMs : null
        },
        sabotage: {
            enabled: settings.sabotage.enabled,
            title: game.activeSabotage?.title || null,
            endsAt: game.activeSabotage && settings.sabotage.enabled ? game.sabotageEndsAt : null
        }
    };
    const {
        killCooldown,
        sabotageCooldown,
        ...publicTimerState
    } = timerState;
    io.to(roomCode).emit('timers:state', publicTimerState);
    game.players
        .filter(player => player.team === 'Impostor' && player.connected && player.id)
        .forEach(player => io.to(player.id).emit('timers:state', {
            ...publicTimerState,
            killCooldown,
            sabotageCooldown
        }));
}

function setGameTimerTimeout(roomCode, game, name, delay, onExpire) {
    clearGameTimerTimeout(game, name);
    game.timerTimeouts[name] = setTimeout(() => {
        game.timerTimeouts[name] = null;
        if (activeGames[roomCode] === game && game.status === 'playing') onExpire();
    }, Math.max(0, delay));
}

function pauseGameTimer(roomCode, game) {
    if (!game.timerSettings.game.enabled || game.gameTimerPaused) return;
    game.gameTimerRemainingMs = Math.max(0, game.gameTimerEndsAt - Date.now());
    game.gameTimerPaused = true;
    clearGameTimerTimeout(game, 'game');
    emitTimerState(roomCode, game);
}

function resumeGameTimer(roomCode, game) {
    if (!game.timerSettings.game.enabled || !game.gameTimerPaused) return;
    game.gameTimerPaused = false;
    game.gameTimerEndsAt = Date.now() + game.gameTimerRemainingMs;
    setGameTimerTimeout(roomCode, game, 'game', game.gameTimerRemainingMs, () => {
        endGame(roomCode, game, {
            winner: 'Impostors',
            reason: 'time',
            title: 'Impostors Win!',
            message: 'The game timer ran out.'
        });
    });
    emitTimerState(roomCode, game);
}

function startDiscussionTimer(roomCode, game) {
    clearGameTimerTimeout(game, 'discussion');
    game.discussionActive = true;
    game.discussionEndsAt = null;
    if (game.timerSettings.discussion.enabled) {
        game.discussionEndsAt = Date.now() + game.timerSettings.discussion.timeSeconds * 1000;
        setGameTimerTimeout(
            roomCode,
            game,
            'discussion',
            game.timerSettings.discussion.timeSeconds * 1000,
            () => startVoting(roomCode, game)
        );
    }
    emitTimerState(roomCode, game);
}

function startVotingTimer(roomCode, game) {
    clearGameTimerTimeout(game, 'discussion');
    clearGameTimerTimeout(game, 'voting');
    game.discussionEndsAt = null;
    game.votingEndsAt = null;
    if (game.timerSettings.voting.enabled) {
        game.votingEndsAt = Date.now() + game.timerSettings.voting.timeSeconds * 1000;
        setGameTimerTimeout(roomCode, game, 'voting', game.timerSettings.voting.timeSeconds * 1000, () => {
            finishVoting(roomCode, game);
        });
    }
    emitTimerState(roomCode, game);
}

function startVoting(roomCode, game) {
    if (game.status !== 'playing' || !game.meetingActive || !game.discussionActive) return;
    game.meetingActive = false;
    game.discussionActive = false;
    game.votingActive = true;
    game.votes = [];
    game.voteResults = null;
    game.resultsStartedAt = 0;
    game.resultsReadyAt = 0;
    game.ejectedPlayer = null;
    startVotingTimer(roomCode, game);
    io.to(roomCode).emit('meeting:state', {
        active: false,
        phase: 'voting',
        type: game.meetingType
    });
    broadcastGameUpdate(roomCode, 'Voting started');
}

function shuffle(array) {
    for (let index = array.length - 1; index > 0; index--) {
        const swapIndex = Math.floor(Math.random() * (index + 1));
        [array[index], array[swapIndex]] = [array[swapIndex], array[index]];
    }
    return array;
}

function getRandomPlayerIcon() {
    return PLAYER_ICON_OPTIONS[Math.floor(Math.random() * PLAYER_ICON_OPTIONS.length)];
}

function rotatePlayerIcons(game) {
    game.players.forEach(player => {
        const availableIcons = PLAYER_ICON_OPTIONS.filter(option => option.icon !== player.icon?.icon);
        player.icon = availableIcons[Math.floor(Math.random() * availableIcons.length)];
        if (player.connected && player.id) {
            io.to(player.id).emit('player:icon_updated', {
                icon: player.icon.icon,
                iconLabel: player.icon.name
            });
        }
    });
}

function pausePlayerIconRotation(game) {
    if (!game.playerIconRotationTimeout) return;

    clearTimeout(game.playerIconRotationTimeout);
    game.playerIconRotationTimeout = null;
    game.playerIconRotationRemainingMs = Math.max(
        0,
        game.playerIconRotationEndsAt - Date.now()
    );
    game.playerIconRotationEndsAt = null;
}

function schedulePlayerIconRotation(roomCode, game) {
    if (game.status !== 'playing' || game.openKillPickerIds.size > 0) return;

    game.playerIconRotationEndsAt = Date.now() + game.playerIconRotationRemainingMs;
    game.playerIconRotationTimeout = setTimeout(() => {
        game.playerIconRotationTimeout = null;
        game.playerIconRotationEndsAt = null;
        if (activeGames[roomCode] !== game || game.status !== 'playing' ||
            game.openKillPickerIds.size > 0) {
            return;
        }

        rotatePlayerIcons(game);
        game.playerIconRotationRemainingMs = PLAYER_ICON_ROTATION_MS;
        schedulePlayerIconRotation(roomCode, game);
    }, game.playerIconRotationRemainingMs);
}

function resumePlayerIconRotation(roomCode, game) {
    if (game.playerIconRotationTimeout || game.openKillPickerIds.size > 0) return;
    schedulePlayerIconRotation(roomCode, game);
}

function stopPlayerIconRotation(game) {
    clearTimeout(game.playerIconRotationTimeout);
    game.playerIconRotationTimeout = null;
    game.playerIconRotationEndsAt = null;
}

function getConnectedPlayers(game) {
    return game.players.filter(player => player.connected);
}

function getIncludedPlayers(game, now = Date.now()) {
    return game.players.filter(player =>
        player.connected ||
        (Number.isFinite(player.disconnectedAt) &&
            now - player.disconnectedAt < INACTIVE_PLAYER_GRACE_MS)
    );
}

function getTaskProgress(game) {
    const crewmates = getIncludedPlayers(game).filter(player => player.team === 'Crewmate');
    const tasks = crewmates.flatMap(player => Array.isArray(player.tasks) ? player.tasks : []);

    return {
        total: tasks.length,
        completed: tasks.filter(task => task.completed).length,
        crewmates
    };
}

function getPlayerList(game) {
    return getConnectedPlayers(game).map(({ id, name, color }) => ({ id, name, color }));
}

function getGamePlayerState(game, viewer) {
    return game.players.map(({ id, name, color, dead, connected }) => ({
        id: id ?? null,
        name,
        color,
        dead: dead === true,
        connected: connected === true,
        canBeKilled: viewer.role === 'Impostor' &&
            game.players.find(player => player.id === id)?.role === 'Crewmate' &&
            dead !== true
    }));
}

function sendPlayerState(game, viewer) {
    io.to(viewer.id).emit('players:state', {
        playerId: viewer.id,
        players: getGamePlayerState(game, viewer)
    });
}

function sendPlayerStates(game) {
    getConnectedPlayers(game).forEach(player => sendPlayerState(game, player));
}

function getVotingResults(game) {
    const players = game.players.map(player => ({
        name: player.name,
        votes: game.votes.filter(vote => vote.targetName === player.name).length
    }));
    const skipVotes = game.votes.filter(vote => vote.targetName === null).length;
    const maxVotes = Math.max(0, ...players.map(player => player.votes));
    const tiedPlayers = players.filter(player => maxVotes > 0 && player.votes === maxVotes);
    const skipTied = maxVotes > 0 && skipVotes === maxVotes;
    const tied = tiedPlayers.length > 1 || (tiedPlayers.length === 1 && skipTied);
    const eliminated = !tied && tiedPlayers.length === 1 && tiedPlayers[0].votes > skipVotes
        ? game.players.find(player => player.name === tiedPlayers[0].name)
        : null;

    return {
        players: players.map(player => ({
            ...player,
            tied: tied && player.votes === maxVotes
        })),
        skipVotes,
        maxVotes,
        skipTied,
        tied,
        eliminatedName: eliminated?.name ?? null
    };
}

function finishVoting(roomCode, game) {
    clearGameTimerTimeout(game, 'discussion');
    clearGameTimerTimeout(game, 'voting');
    game.discussionEndsAt = null;
    game.votingEndsAt = null;
    game.meetingActive = false;
    game.discussionActive = false;
    game.votingActive = false;
    game.resultsActive = true;
    game.resultsStartedAt = Date.now();
    const votingResults = getVotingResults(game);
    game.voteResults = {
        ...votingResults,
        revealElapsedMs: 0,
        revealIntervalMs: 2000
    };
    game.voteHistory.push({
        meeting: game.voteHistory.length + 1,
        recordedAt: new Date(game.resultsStartedAt).toISOString(),
        votes: game.votes.map(vote => ({
            voter: vote.voterName,
            target: vote.targetName ?? 'Skip'
        })),
        tally: votingResults.players.map(player => ({
            name: player.name,
            votes: player.votes
        })),
        skipVotes: votingResults.skipVotes,
        tied: votingResults.tied,
        eliminated: votingResults.eliminatedName
    });
    game.ejectedPlayer = game.voteResults.eliminatedName
        ? game.players.find(player => player.name === game.voteResults.eliminatedName)
        : null;
    if (game.ejectedPlayer) {
        game.ejectedPlayer.dead = true;
        game.ejectedPlayer.role = 'Dead';
    }
    game.resultsReadyAt = game.resultsStartedAt +
        Math.max(0, game.voteResults.players.length) * game.voteResults.revealIntervalMs;

    io.to(roomCode).emit('meeting:state', {
        active: false,
        phase: 'results',
        type: game.meetingType
    });
    sendPlayerStates(game);
    io.to(roomCode).emit('voting:results', {
        ...game.voteResults,
        revealElapsedMs: 0
    });
    emitTimerState(roomCode, game);
    broadcastGameUpdate(roomCode, 'Voting ended; results are being revealed');
}

function maybeFinishVoting(roomCode, game) {
    if (!game.votingActive) return;
    const eligibleVoters = getConnectedPlayers(game).filter(player => !player.dead);
    if (eligibleVoters.length > 0 && eligibleVoters.every(player =>
        game.votes.some(vote => vote.voterName === player.name)
    )) {
        finishVoting(roomCode, game);
    }
}

function reportDeathsAtMeeting(game) {
    if (game.pendingDeaths.length === 0) return;

    io.to(game.hostId).emit('game:update', {
        message: `Died before the meeting: ${game.pendingDeaths.join(', ')}`
    });
    game.pendingDeaths = [];
}

function broadcastGameUpdate(roomCode, message) {
    const game = activeGames[roomCode];
    if (game?.activityLog) {
        game.activityLog.push({
            timestamp: new Date().toISOString(),
            message
        });
    }
    io.to(roomCode).emit('game:update', { message });
}

function getGameAnalytics(game, roomCode) {
    const participants = game.players.filter(player =>
        player.team === 'Crewmate' || player.team === 'Impostor'
    );

    return {
        roomCode,
        startedAt: new Date(game.startedAt).toISOString(),
        endedAt: new Date(game.endedAt).toISOString(),
        durationMs: game.endedAt - game.startedAt,
        winner: game.endResult.winner,
        endReason: game.endResult.reason,
        playerCount: participants.length,
        totalVotes: game.voteHistory.reduce((total, meeting) => total + meeting.votes.length, 0),
        players: game.players.map(player => ({
            name: player.name,
            role: player.team || 'Not assigned',
            connected: player.connected === true,
            dead: player.dead === true,
            votedOut: player.votedOut === true,
            tasksCompleted: Array.isArray(player.tasks)
                ? player.tasks.filter(task => task.completed).length
                : 0,
            taskCount: Array.isArray(player.tasks) ? player.tasks.length : 0
        })),
        voteHistory: game.voteHistory,
        killHistory: game.killHistory,
        activityLog: game.activityLog
    };
}

function checkGameEnd(roomCode, game) {
    if (game.status !== 'playing') return;

    const { total, completed, crewmates } = getTaskProgress(game);
    if (crewmates.length > 0 && total > 0 && completed === total) {
        endGame(roomCode, game, {
            winner: 'Crewmates',
            reason: 'tasks',
            title: 'Crewmates Win!',
            message: 'All active crewmates completed their tasks.'
        });
        return;
    }

    const impostors = game.players.filter(player => player.team === 'Impostor');
    if (impostors.length > 0 && impostors.every(player => player.votedOut === true)) {
        endGame(roomCode, game, {
            winner: 'Crewmates',
            reason: 'votes',
            title: 'Crewmates Win!',
            message: 'All impostors were voted out.'
        });
        return;
    }

    const activePlayers = getIncludedPlayers(game).filter(player => !player.dead);
    const activeImpostors = activePlayers.filter(player => player.team === 'Impostor').length;
    const activeCrewmates = activePlayers.filter(player => player.team === 'Crewmate').length;
    if (activeImpostors > 0 && activeImpostors >= activeCrewmates) {
        endGame(roomCode, game, {
            winner: 'Impostors',
            reason: 'parity',
            title: 'Impostors Win!',
            message: 'The impostors have reached parity with the crewmates.'
        });
    }
}

function endGame(roomCode, game, result) {
    if (game.status !== 'playing') return;

    game.status = 'ended';
    Object.keys(game.timerTimeouts || {}).forEach(name => clearGameTimerTimeout(game, name));
    stopPlayerIconRotation(game);
    game.openKillPickerIds.clear();
    game.endedAt = Date.now();
    game.endResult = result;
    game.players.forEach(player => {
        clearTimeout(player.disconnectTimer);
        player.disconnectTimer = null;
    });
    broadcastGameUpdate(roomCode, result.message);
    game.analytics = getGameAnalytics(game, roomCode);
    io.to(roomCode).emit('game:ended', result);
    io.to(game.hostId).emit('host:game_analytics', game.analytics);
    console.log(`Game ended in room ${roomCode}: ${result.reason}`);
}

function removeGame(roomCode, game) {
    if (activeGames[roomCode] !== game) return false;

    stopPlayerIconRotation(game);
    game.openKillPickerIds.clear();
    game.players.forEach(player => {
        clearTimeout(player.disconnectTimer);
        player.disconnectTimer = null;
    });
    io.in(roomCode).socketsLeave(roomCode);
    delete activeGames[roomCode];
    console.log(`Game removed: ${roomCode}`);
    return true;
}

function isValidGameConfig(config) {
    const validTimers = !config?.timers || (
        typeof config.timers === 'object' &&
        !Array.isArray(config.timers) &&
        Object.entries(config.timers).every(([name, timer]) => {
            if (!TIMER_NAMES.includes(name) || !timer || typeof timer !== 'object' ||
                Array.isArray(timer) || ('enabled' in timer && typeof timer.enabled !== 'boolean')) {
                return false;
            }
            const durationName = name === 'game' ? 'timeMinutes' : 'timeSeconds';
            return !(durationName in timer) ||
                (Number.isFinite(timer[durationName]) && timer[durationName] >= 0);
        })
    );

    return config &&
        typeof config === 'object' &&
        config.gameSettings &&
        Number.isInteger(config.gameSettings.impostorCount) &&
        config.gameSettings.impostorCount >= 0 &&
        validTimers &&
        Array.isArray(config.tasks) &&
        config.tasks.every(task =>
            task && typeof task.id === 'string' &&
            typeof task.title === 'string' &&
            typeof task.description === 'string' &&
            typeof task.hint === 'string'
        ) &&
        Array.isArray(config.sabotages) &&
        config.sabotages.every(sabotage =>
            sabotage && typeof sabotage.id === 'string' &&
            typeof sabotage.title === 'string' &&
            typeof sabotage.description === 'string'
        );
}

io.on('connection', (socket) => {

    // Host creates game
    socket.on('host:create_game', (data = {}) => {
        const roomCode = typeof data.roomCode === 'string' ? data.roomCode.trim().toUpperCase() : '';
        const config = data.config ?? defaultConfig;

        if (!roomCode) {
            socket.emit('error_message', 'Please enter a room code.');
            return;
        }
        if (activeGames[roomCode]) {
            socket.emit('error_message', 'That room code is already in use.');
            return;
        }
        if (!isValidGameConfig(config)) {
            socket.emit('error_message', 'Invalid game configuration. Check the settings, tasks, and sabotages.');
            return;
        }

        const normalizedConfig = { ...config, timers: getTimerSettings(config) };
        activeGames[roomCode] = {
            hostId: socket.id,
            config: normalizedConfig,
            timerSettings: normalizedConfig.timers,
            players: [],
            status: 'lobby',
            meetingActive: false,
            discussionActive: false,
            votingActive: false,
            resultsActive: false,
            votes: [],
            voteResults: null,
            resultsStartedAt: 0,
            resultsReadyAt: 0,
            ejectedPlayer: null,
            meetingType: null,
            meetingReporter: null,
            meetingBodyName: null,
            pendingDeaths: [],
            activeSabotage: null,
            timerTimeouts: {},
            playerIconRotationTimeout: null,
            playerIconRotationEndsAt: null,
            playerIconRotationRemainingMs: PLAYER_ICON_ROTATION_MS,
            openKillPickerIds: new Set(),
            killCooldownUntil: 0,
            sabotageCooldownUntil: 0,
            discussionEndsAt: null,
            votingEndsAt: null,
            gameTimerEndsAt: null,
            gameTimerRemainingMs: 0,
            gameTimerPaused: false,
            sabotageEndsAt: null,
            endResult: null,
            activityLog: []
        };

        socket.join(roomCode);
        socket.emit('game_created_success', { roomCode });
        broadcastGameUpdate(roomCode, 'Game created');
        console.log(`Game created: ${roomCode}`);
    });

    // Player joins game
    socket.on('player:join_game', (data) => {
        const roomCode = typeof data?.roomCode === 'string' ? data.roomCode.trim().toUpperCase() : '';
        const playerName = typeof data?.playerName === 'string' ? data.playerName.trim() : '';
        const requestedColor = isValidPlayerColor(data?.playerColor) ? data.playerColor : null;

        if (!roomCode || !playerName) {
            socket.emit('error_message', 'Please enter a name and room code!');
            return;
        }

        const game = activeGames[roomCode];

        if (!game) {
            socket.emit('error_message', 'Room code not found!');
            return;
        }

        let player = game.players.find(existingPlayer =>
            existingPlayer.name.toLowerCase() === playerName.toLowerCase()
        );

        if (player?.connected) {
            socket.emit('error_message', 'A player with that name is already connected!');
            return;
        }

        if (!player) {
            const usedColors = game.players.map(existingPlayer => existingPlayer.color);
            player = {
                name: playerName,
                color: game.players.length < 5
                    ? getDistinctPlayerColor(usedColors)
                    : requestedColor || getDistinctPlayerColor(usedColors),
                role: null,
                tasks: null,
                dead: false
            };
            game.players.push(player);
        } else if (!isValidPlayerColor(player.color)) {
            player.color = getDistinctPlayerColor(
                game.players.filter(existingPlayer => existingPlayer !== player).map(existingPlayer => existingPlayer.color)
            );
        }

        player.id = socket.id;
        player.connected = true;
        player.disconnectedAt = null;
        clearTimeout(player.disconnectTimer);
        player.disconnectTimer = null;
        player.dead = player.dead === true;
        socket.join(roomCode);

        // Tell player they joined successfully
        socket.emit('join_success', { roomCode, color: player.color, status: game.status });

        // Send updated player list to EVERYONE in the room (including host)
        io.to(roomCode).emit('update_player_list', getPlayerList(game));
        broadcastGameUpdate(roomCode, `${player.name} joined`);
        if (game.status === 'playing' && player.role && player.tasks) {
            socket.emit('game_started', {
                role: player.role,
                team: player.team,
                icon: player.icon?.icon,
                iconLabel: player.icon?.name,
                tasks: player.tasks,
                sabotages: game.config.sabotages
            });
            sendPlayerState(game, player);
            if (player.votedOut) {
                socket.emit('player:voted_out', { role: player.team });
            }
        }
        socket.emit('meeting:state', {
            active: game.meetingActive,
            phase: game.meetingActive
                ? game.discussionActive
                    ? 'discussion'
                    : 'called'
                : game.votingActive
                    ? 'voting'
                    : game.resultsActive
                        ? 'results'
                        : 'none',
            type: game.meetingType,
            reporterName: game.meetingReporter,
            bodyName: game.meetingBodyName
        });
        emitTimerState(roomCode, game);
        if (game.votingActive) {
            const playerVote = game.votes.find(vote => vote.voterName === player.name);
            socket.emit('player:vote_status', {
                hasVoted: Boolean(playerVote),
                votedFor: playerVote
                    ? playerVote.targetName === null
                        ? 'skip'
                        : game.players.find(target => target.name === playerVote.targetName)?.id ?? null
                    : null
            });
        } else if (game.resultsActive && game.voteResults) {
            socket.emit('voting:results', {
                ...game.voteResults,
                revealElapsedMs: Date.now() - game.resultsStartedAt
            });
        }
        if (game.status === 'ended' && game.endResult) {
            socket.emit('game:ended', game.endResult);
        }

        console.log(`${player.name} joined room ${roomCode}`);
    });

    socket.on('player:update_color', (data) => {
        const color = data?.color;
        if (!isValidPlayerColor(color)) {
            socket.emit('error_message', 'Please select a valid, darker player color.');
            return;
        }

        const gameEntry = Object.entries(activeGames).find(([, game]) =>
            game.players.some(player => player.id === socket.id)
        );
        if (!gameEntry) return;

        const [roomCode, game] = gameEntry;
        const player = game.players.find(existingPlayer => existingPlayer.id === socket.id);
        if (!player || game.status !== 'lobby') return;

        player.color = color;
        io.to(roomCode).emit('update_player_list', getPlayerList(game));
    });

    socket.on('disconnect', () => {
        for (const [code, game] of Object.entries(activeGames)) {
            if (game.hostId === socket.id) {
                if (game.status === 'ended') removeGame(code, game);
                continue;
            }
            const player = game.players.find(existingPlayer => existingPlayer.id === socket.id);
            if (player) {
                if (game.openKillPickerIds.delete(socket.id) && game.openKillPickerIds.size === 0) {
                    resumePlayerIconRotation(code, game);
                }
                player.killChallenge = null;
                const playerName = player.name;
                player.connected = false;
                player.id = null;
                player.disconnectedAt = Date.now();
                clearTimeout(player.disconnectTimer);
                player.disconnectTimer = setTimeout(() => {
                    if (!player.connected && player.disconnectedAt !== null) {
                        checkGameEnd(code, game);
                    }
                }, INACTIVE_PLAYER_GRACE_MS + 1);
                io.to(code).emit('update_player_list', getPlayerList(game));
                broadcastGameUpdate(code, `${playerName} disconnected`);
                maybeFinishVoting(code, game);
                break;
            }
        }
    });

    socket.on('host:start_game', ({ roomCode }) => {
        const game = activeGames[roomCode];
        if (!game || game.hostId !== socket.id || game.status !== 'lobby') return;

        const players = getConnectedPlayers(game);
        const settings = game.config.gameSettings;
        const allTasks = game.config.tasks;

        game.meetingActive = false;
        game.discussionActive = false;
        game.votingActive = false;
        game.resultsActive = false;
        game.votes = [];
        game.voteResults = null;
        game.resultsStartedAt = 0;
        game.resultsReadyAt = 0;
        game.ejectedPlayer = null;
        game.meetingType = null;
        game.meetingReporter = null;
        game.meetingBodyName = null;
        game.pendingDeaths = [];
        game.activeSabotage = null;
        stopPlayerIconRotation(game);
        game.openKillPickerIds.clear();
        game.playerIconRotationRemainingMs = PLAYER_ICON_ROTATION_MS;
        Object.keys(game.timerTimeouts).forEach(name => clearGameTimerTimeout(game, name));
        game.killCooldownUntil = 0;
        game.sabotageCooldownUntil = 0;
        game.discussionEndsAt = null;
        game.votingEndsAt = null;
        game.gameTimerRemainingMs = game.timerSettings.game.enabled
            ? game.timerSettings.game.timeMinutes * 60 * 1000
            : 0;
        game.gameTimerPaused = false;
        game.gameTimerEndsAt = game.timerSettings.game.enabled
            ? Date.now() + game.gameTimerRemainingMs
            : null;
        game.sabotageEndsAt = null;
        game.endResult = null;
        game.startedAt = Date.now();
        game.endedAt = null;
        game.voteHistory = [];
        game.killHistory = [];

        // 1. Shuffle players and determine how many impostors to assign
        const shuffledPlayers = shuffle([...players]);
        const impostorCount = Math.max(0, Math.min(settings.impostorCount, shuffledPlayers.length - 1));

        socket.emit('host:started_game', { roomCode });

        // 2. Assign roles and tasks to each player individually
        shuffledPlayers.forEach((player, index) => {
            const isImpostor = index < impostorCount;
            
            const assignedTasks = shuffle(allTasks.map(task => ({ ...task, completed: false }))).slice(0, 5);

            player.role = isImpostor ? 'Impostor' : 'Crewmate';
            player.team = player.role;
            player.icon = getRandomPlayerIcon();
            player.killChallenge = null;
            player.previousKillChoices = [];
            player.tasks = assignedTasks;
            player.dead = false;
            player.votedOut = false;
            player.bodyReported = false;
            // Send private role and task data directly to that specific player's socket
            io.to(player.id).emit('game_started', {
                role: player.role,
                team: player.team,
                icon: player.icon.icon,
                iconLabel: player.icon.name,
                tasks: assignedTasks,
                sabotages: game.config.sabotages
            });
        });

        // 3. Update game status and notify host
        game.status = 'playing';
        schedulePlayerIconRotation(roomCode, game);
        if (game.timerSettings.game.enabled) {
            setGameTimerTimeout(roomCode, game, 'game', game.gameTimerRemainingMs, () => {
                endGame(roomCode, game, {
                    winner: 'Impostors',
                    reason: 'time',
                    title: 'Impostors Win!',
                    message: 'The game timer ran out.'
                });
            });
        }
        sendPlayerStates(game);
        io.to(roomCode).emit('host_game_started');
        io.to(roomCode).emit('meeting:state', { active: false, phase: 'none' });
        io.to(roomCode).emit('sabotage:state', { active: false });
        emitTimerState(roomCode, game);
        broadcastGameUpdate(roomCode, 'Game started');
        checkGameEnd(roomCode, game);
        console.log(`Game started in room ${roomCode} with ${impostorCount} impostors.`);
    });

    socket.on('host:end_game', ({ roomCode } = {}) => {
        const game = activeGames[roomCode];
        if (!game || game.hostId !== socket.id || game.status !== 'playing') return;

        endGame(roomCode, game, {
            winner: 'Host ended',
            reason: 'host_ended',
            title: 'Game Ended',
            message: 'The host ended the game.'
        });
    });

    socket.on('host:close_game', (data = {}, acknowledge) => {
        const roomCode = typeof data.roomCode === 'string'
            ? data.roomCode.trim().toUpperCase()
            : '';
        const game = activeGames[roomCode];
        if (!game || game.hostId !== socket.id || game.status !== 'ended') {
            if (typeof acknowledge === 'function') {
                acknowledge({ success: false, message: 'There is no ended game to close.' });
            }
            return;
        }

        removeGame(roomCode, game);
        if (typeof acknowledge === 'function') acknowledge({ success: true });
    });

    socket.on('player:emergency_meeting', () => {
        const gameEntry = Object.entries(activeGames).find(([, game]) =>
            game.players.some(player => player.id === socket.id)
        );
        if (!gameEntry) return;

        const [roomCode, game] = gameEntry;
        const player = game.players.find(existingPlayer => existingPlayer.id === socket.id);
        if (!player || player.dead) return;
        if (game.status !== 'playing' || game.meetingActive || game.votingActive || game.resultsActive) return;

        game.meetingActive = true;
        game.discussionActive = false;
        game.votingActive = false;
        game.resultsActive = false;
        game.votes = [];
        game.voteResults = null;
        game.resultsStartedAt = 0;
        game.resultsReadyAt = 0;
        game.ejectedPlayer = null;
        game.meetingType = 'emergency';
        game.meetingReporter = null;
        game.meetingBodyName = null;
        pauseGameTimer(roomCode, game);
        clearGameTimerTimeout(game, 'discussion');
        game.discussionEndsAt = null;
        io.to(roomCode).emit('meeting:state', {
            active: true,
            phase: 'called',
            type: game.meetingType
        });
        emitTimerState(roomCode, game);
        sendPlayerStates(game);
        broadcastGameUpdate(roomCode, 'Emergency meeting called');
        reportDeathsAtMeeting(game);
    });

    socket.on('host:meeting_toggle', ({ roomCode }) => {
        const game = activeGames[roomCode];
        if (!game || game.hostId !== socket.id || game.status !== 'playing') return;

        if (game.meetingActive) {
            if (!game.discussionActive) {
                startDiscussionTimer(roomCode, game);
                io.to(roomCode).emit('meeting:state', {
                    active: true,
                    phase: 'discussion',
                    type: game.meetingType,
                    reporterName: game.meetingReporter,
                    bodyName: game.meetingBodyName
                });
                broadcastGameUpdate(roomCode, 'Discussion started');
                return;
            }
            startVoting(roomCode, game);
            return;
        } else if (game.votingActive) {
            finishVoting(roomCode, game);
            return;
        } else if (game.resultsActive) {
            if (Date.now() < game.resultsReadyAt) return;

            const ejectedPlayer = game.ejectedPlayer;
            const ejectedRole = ejectedPlayer?.team;
            if (ejectedPlayer) ejectedPlayer.votedOut = true;
            game.resultsActive = false;
            game.voteResults = null;
            game.resultsStartedAt = 0;
            game.resultsReadyAt = 0;
            game.ejectedPlayer = null;
            game.meetingType = null;
            game.meetingReporter = null;
            game.meetingBodyName = null;
            if (ejectedPlayer?.connected && ejectedRole) {
                io.to(ejectedPlayer.id).emit('player:voted_out', { role: ejectedRole });
            }
            checkGameEnd(roomCode, game);
            if (game.status === 'ended') return;
            resumeGameTimer(roomCode, game);
        } else {
            game.meetingActive = true;
            game.discussionActive = false;
            game.votingActive = false;
            game.resultsActive = false;
            game.votes = [];
            game.voteResults = null;
            game.resultsStartedAt = 0;
            game.resultsReadyAt = 0;
            game.ejectedPlayer = null;
            game.meetingType = 'emergency';
            game.meetingReporter = null;
            game.meetingBodyName = null;
            pauseGameTimer(roomCode, game);
            clearGameTimerTimeout(game, 'discussion');
            game.discussionEndsAt = null;
            emitTimerState(roomCode, game);
        }
        io.to(roomCode).emit('meeting:state', {
            active: game.meetingActive,
            phase: game.meetingActive
                ? game.discussionActive
                    ? 'discussion'
                    : 'called'
                : game.votingActive
                    ? 'voting'
                    : game.resultsActive
                        ? 'results'
                        : 'none',
            type: game.meetingType
        });
        if (game.meetingActive) {
            sendPlayerStates(game);
            reportDeathsAtMeeting(game);
        } else if (game.resultsActive) {
            sendPlayerStates(game);
            io.to(roomCode).emit('voting:results', {
                ...game.voteResults,
                revealElapsedMs: 0
            });
        } else if (!game.votingActive) {
            sendPlayerStates(game);
        }
        const updateMessage = game.meetingActive
            ? 'Emergency meeting called by host'
            : game.votingActive
                ? 'Voting started'
                : game.resultsActive
                    ? 'Voting ended; results are being revealed'
                    : 'Voting results cleared';
        broadcastGameUpdate(roomCode, updateMessage);
    });

    socket.on('player:cast_vote', ({ targetId, skip } = {}) => {
        const gameEntry = Object.entries(activeGames).find(([, candidate]) =>
            candidate.players.some(player => player.id === socket.id)
        );
        if (!gameEntry) {
            socket.emit('player:vote_result', {
                success: false,
                message: 'You are not in an active game.'
            });
            return;
        }

        const [roomCode, game] = gameEntry;
        const voter = game.players.find(player => player.id === socket.id);
        if (game.status !== 'playing' || !game.votingActive || !voter || voter.dead) {
            socket.emit('player:vote_result', {
                success: false,
                message: 'You cannot vote right now.'
            });
            return;
        }

        if (game.votes.some(vote => vote.voterName === voter.name)) {
            socket.emit('player:vote_result', {
                success: false,
                message: 'You have already voted.'
            });
            return;
        }

        let targetName = null;
        if (skip !== true) {
            const target = game.players.find(player =>
                player.id === targetId && player.connected && !player.dead
            );
            if (!target || target === voter) {
                socket.emit('player:vote_result', {
                    success: false,
                    message: 'That player is not available to vote for.'
                });
                return;
            }
            targetName = target.name;
        }

        game.votes.push({ voterName: voter.name, targetName });
        const votedFor = targetName === null
            ? 'skip'
            : game.players.find(player => player.name === targetName).id;
        socket.emit('player:vote_result', { success: true, votedFor });
        socket.emit('player:vote_status', { hasVoted: true, votedFor });
        maybeFinishVoting(roomCode, game);
    });

    socket.on('host:complete_sabotage', ({ roomCode } = {}) => {
        const game = activeGames[roomCode];
        if (!game || game.hostId !== socket.id || game.status !== 'playing' || !game.activeSabotage) return;

        const { title } = game.activeSabotage;
        clearGameTimerTimeout(game, 'sabotage');
        game.activeSabotage = null;
        game.sabotageEndsAt = null;
        io.to(roomCode).emit('sabotage:completed', { title });
        io.to(roomCode).emit('sabotage:state', { active: false });
        emitTimerState(roomCode, game);
        broadcastGameUpdate(roomCode, `Sabotage completed: ${title}`);
    });

    socket.on('player:report_body', ({ targetName } = {}) => {
        const gameEntry = Object.entries(activeGames).find(([, game]) =>
            game.players.some(player => player.id === socket.id)
        );
        if (!gameEntry) {
            socket.emit('player:report_result', {
                success: false,
                message: 'You are not in an active game.'
            });
            return;
        }

        const [roomCode, game] = gameEntry;
        const reporter = game.players.find(existingPlayer => existingPlayer.id === socket.id);
        const target = typeof targetName === 'string'
            ? game.players.find(existingPlayer =>
                existingPlayer.name.toLowerCase() === targetName.trim().toLowerCase()
            )
            : null;

        if (game.status !== 'playing' || game.meetingActive || game.votingActive || game.resultsActive ||
            !reporter || reporter.dead) {
            socket.emit('player:report_result', {
                success: false,
                message: 'You cannot report a body right now.'
            });
            return;
        }

        if (!target || target === reporter) {
            socket.emit('player:report_result', {
                success: false,
                message: 'That player is not available to report.'
            });
            return;
        }

        if (!target.dead) {
            socket.emit('player:report_result', {
                success: false,
                message: 'That player is not dead.'
            });
            return;
        }

        if (target.bodyReported) {
            socket.emit('player:report_result', {
                success: false,
                message: 'That body has already been reported.'
            });
            return;
        }

        target.bodyReported = true;
        game.meetingActive = true;
        game.discussionActive = false;
        game.votingActive = false;
        game.resultsActive = false;
        game.votes = [];
        game.voteResults = null;
        game.resultsStartedAt = 0;
        game.resultsReadyAt = 0;
        game.ejectedPlayer = null;
        game.meetingType = 'body_found';
        game.meetingReporter = reporter.name;
        game.meetingBodyName = target.name;
        pauseGameTimer(roomCode, game);
        clearGameTimerTimeout(game, 'discussion');
        game.discussionEndsAt = null;
        io.to(roomCode).emit('meeting:state', {
            active: true,
            phase: 'called',
            type: game.meetingType,
            reporterName: reporter.name,
            bodyName: target.name
        });
        emitTimerState(roomCode, game);
        sendPlayerStates(game);
        broadcastGameUpdate(roomCode, `${reporter.name} found ${target.name}'s body`);
        reportDeathsAtMeeting(game);
        socket.emit('player:report_result', { success: true });
    });

    socket.on('player:kill_picker_state', ({ open } = {}) => {
        const gameEntry = Object.entries(activeGames).find(([, game]) =>
            game.players.some(player => player.id === socket.id)
        );
        if (!gameEntry) return;

        const [roomCode, game] = gameEntry;
        const player = game.players.find(existingPlayer => existingPlayer.id === socket.id);
        if (!player) return;

        if (open === true) {
            if (game.status !== 'playing' || player.role !== 'Impostor' || player.dead) return;
            if (!game.openKillPickerIds.has(socket.id)) {
                const shouldPause = game.openKillPickerIds.size === 0;
                game.openKillPickerIds.add(socket.id);
                if (shouldPause) pausePlayerIconRotation(game);
            }
            return;
        }

        if (game.openKillPickerIds.delete(socket.id) && game.openKillPickerIds.size === 0) {
            resumePlayerIconRotation(roomCode, game);
        }
    });

    socket.on('player:kill_challenge', ({ targetId } = {}) => {
        const gameEntry = Object.entries(activeGames).find(([, game]) =>
            game.players.some(player => player.id === socket.id)
        );
        if (!gameEntry) {
            socket.emit('player:kill_challenge_result', {
                success: false,
                message: 'You are not in an active game.'
            });
            return;
        }

        const [, game] = gameEntry;
        const player = game.players.find(existingPlayer => existingPlayer.id === socket.id);
        const target = game.players.find(existingPlayer => existingPlayer.id === targetId);
        if (game.status !== 'playing' || game.meetingActive || game.votingActive || game.resultsActive ||
            !player || player.role !== 'Impostor' || player.dead) {
            socket.emit('player:kill_challenge_result', {
                success: false,
                message: 'You cannot kill a player right now.'
            });
            return;
        }

        if (game.timerSettings.killCooldown.enabled && game.killCooldownUntil > Date.now()) {
            socket.emit('player:kill_challenge_result', {
                success: false,
                message: `Kill cooldown: ${Math.ceil((game.killCooldownUntil - Date.now()) / 1000)} seconds remaining.`
            });
            return;
        }

        if (!target || target === player || !target.connected ||
            target.dead || target.role !== 'Crewmate' || !target.icon) {
            socket.emit('player:kill_challenge_result', {
                success: false,
                message: 'That player is not available to kill.'
            });
            return;
        }

        const previousChoiceIcons = new Set(
            (player.previousKillChoices || []).map(choice => choice.icon)
        );
        const availableChoices = PLAYER_ICON_OPTIONS.filter(option =>
            option.icon !== target.icon.icon && !previousChoiceIcons.has(option.icon)
        );
        const choices = shuffle([
            target.icon,
            ...shuffle(availableChoices).slice(0, 5)
        ]);
        const challengeId = crypto.randomBytes(16).toString('hex');
        player.killChallenge = {
            challengeId,
            targetId: target.id,
            choices,
            expiresAt: Date.now() + KILL_CHALLENGE_TTL_MS
        };
        socket.emit('player:kill_challenge_result', {
            success: true,
            challengeId,
            targetId: target.id,
            targetName: target.name,
            choices
        });
    });

    socket.on('player:kill_player', ({ targetId, challengeId, selectedIcon } = {}) => {
        const gameEntry = Object.entries(activeGames).find(([, game]) =>
            game.players.some(player => player.id === socket.id)
        );
        if (!gameEntry) {
            socket.emit('player:kill_result', {
                success: false,
                message: 'You are not in an active game.'
            });
            return;
        }

        const [roomCode, game] = gameEntry;
        const player = game.players.find(existingPlayer => existingPlayer.id === socket.id);
        const target = game.players.find(existingPlayer => existingPlayer.id === targetId);

        if (game.status !== 'playing' || game.meetingActive || game.votingActive || game.resultsActive ||
            !player || player.role !== 'Impostor' || player.dead) {
            socket.emit('player:kill_result', {
                success: false,
                message: 'You cannot kill a player right now.'
            });
            return;
        }

        if (game.timerSettings.killCooldown.enabled && game.killCooldownUntil > Date.now()) {
            socket.emit('player:kill_result', {
                success: false,
                message: `Kill cooldown: ${Math.ceil((game.killCooldownUntil - Date.now()) / 1000)} seconds remaining.`
            });
            return;
        }

        if (!target || target === player || !target.connected ||
            target.dead || target.role !== 'Crewmate') {
            if (player) player.killChallenge = null;
            socket.emit('player:kill_result', {
                success: false,
                message: 'That player is not available to kill.'
            });
            return;
        }

        const challenge = player.killChallenge;
        player.killChallenge = null;
        if (!challenge || challenge.challengeId !== challengeId ||
            challenge.targetId !== target.id || challenge.expiresAt < Date.now() ||
            !challenge.choices.some(choice => choice.icon === selectedIcon)) {
            socket.emit('player:kill_result', {
                success: false,
                message: 'Icon check expired. Select the player again and try once more.'
            });
            return;
        }

        if (selectedIcon !== target.icon?.icon) {
            player.previousKillChoices = challenge.choices;
            rotatePlayerIcons(game);
            socket.emit('player:kill_result', {
                success: false,
                message: 'Incorrect icon. Select the player again and try once more.'
            });
            return;
        }

        player.previousKillChoices = [];
        target.dead = true;
        target.role = 'Dead';
        game.killHistory.push({
            timestamp: new Date().toISOString(),
            impostor: player.name,
            target: target.name
        });
        game.pendingDeaths.push(target.name);
        if (game.timerSettings.killCooldown.enabled) {
            game.killCooldownUntil = Date.now() + game.timerSettings.killCooldown.timeSeconds * 1000;
            emitTimerState(roomCode, game);
        }
        io.to(target.id).emit('player:died', { team: target.team });
        socket.emit('player:kill_result', { success: true });
        checkGameEnd(roomCode, game);
    });

    socket.on('player:sabotage', ({ sabotageId } = {}) => {
        const gameEntry = Object.entries(activeGames).find(([, game]) =>
            game.players.some(player => player.id === socket.id)
        );
        if (!gameEntry) {
            socket.emit('player:sabotage_result', {
                success: false,
                message: 'You are not in an active game.'
            });
            return;
        }

        const [roomCode, game] = gameEntry;
        const player = game.players.find(existingPlayer => existingPlayer.id === socket.id);
        const sabotage = game.config.sabotages.find(item => item.id === sabotageId);

        if (game.status !== 'playing' || game.meetingActive || game.votingActive || game.resultsActive ||
            !player || player.team !== 'Impostor') {
            socket.emit('player:sabotage_result', {
                success: false,
                message: 'You cannot trigger a sabotage right now.'
            });
            return;
        }

        if (!sabotage) {
            socket.emit('player:sabotage_result', {
                success: false,
                message: 'That sabotage is not available.'
            });
            return;
        }

        if (game.activeSabotage) {
            socket.emit('player:sabotage_result', {
                success: false,
                message: 'A sabotage is already active.'
            });
            return;
        }

        if (game.timerSettings.sabotageCooldown.enabled && game.sabotageCooldownUntil > Date.now()) {
            socket.emit('player:sabotage_result', {
                success: false,
                message: `Sabotage cooldown: ${Math.ceil((game.sabotageCooldownUntil - Date.now()) / 1000)} seconds remaining.`
            });
            return;
        }

        game.activeSabotage = sabotage;
        if (game.timerSettings.sabotageCooldown.enabled) {
            game.sabotageCooldownUntil = Date.now() + game.timerSettings.sabotageCooldown.timeSeconds * 1000;
        }
        game.sabotageEndsAt = game.timerSettings.sabotage.enabled
            ? Date.now() + game.timerSettings.sabotage.timeSeconds * 1000
            : null;
        if (game.sabotageEndsAt !== null) {
            setGameTimerTimeout(
                roomCode,
                game,
                'sabotage',
                game.timerSettings.sabotage.timeSeconds * 1000,
                () => endGame(roomCode, game, {
                    winner: 'Impostors',
                    reason: 'sabotage',
                    title: 'Impostors Win!',
                    message: `${sabotage.title} was not resolved in time.`
                })
            );
        }
        io.to(roomCode).emit('sabotage:started', {
            title: sabotage.title,
            description: sabotage.description
        });
        io.to(roomCode).emit('sabotage:state', { active: true, title: sabotage.title });
        emitTimerState(roomCode, game);
        broadcastGameUpdate(roomCode, `Sabotage triggered: ${sabotage.title}`);
        socket.emit('player:sabotage_result', { success: true });
    });

    socket.on('task:completed', (data) => {
        const taskId = data?.taskId;
        const gameEntry = Object.entries(activeGames).find(([, game]) =>
            game.players.some(player => player.id === socket.id)
        );
        if (!gameEntry) return;
        const [roomCode, game] = gameEntry;

        const player = game.players.find(p => p.id === socket.id);
        if (!player || game.status !== 'playing' || !Array.isArray(player.tasks)) return;

        const task = player.tasks.find(t => t.id === taskId);
        if (!task || task.completed) return;

        task.completed = true;
        console.log(`${player.name} completed task ${task.title}`);
        broadcastGameUpdate(roomCode, `${player.name} completed ${task.title}`);

        const allTasksCompleted = player.tasks.every(t => t.completed);
        if (allTasksCompleted) {
            io.to(player.id).emit('all_tasks_completed');
            broadcastGameUpdate(roomCode, `${player.name} completed all tasks`);
        }

        checkGameEnd(roomCode, game);
    });
});



// 4. Start the server on port 3000
const PORT = 80;
server.listen(PORT, '0.0.0.0', () => {
    console.log(`Game server running at http://localhost:${PORT}`);
});