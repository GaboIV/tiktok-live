const { WebcastPushConnection } = require('tiktok-live-connector');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const username = "rutif.4";

/**
 * ✅ TODO configurable desde código
 */
const CONFIG = {
  // Top N a mostrar
  topChatters: 3,
  topGifters: 3,

  // Umbrales
  fanActiveAtComments: 5,      // alerta "fan activo" al llegar a X comentarios
  vipAtDiamonds: 50,           // VIP si acumuló >= X diamantes en el live

  // Puntos (gamificación)
  points: {
    comment: 1,                // 1 punto por comentario
    diamond: 1,                // 1 punto por diamante (puedes subirlo)
    giftBonusMinDiamonds: 1,   // si quieres bonus por regalo, déjalo >0
    giftBonusPoints: 0         // ej: 10 puntos extra por cada regalo recibido
  },

  // Metas
  goals: {
    comments: 1000,
    diamonds: 500
  },

  // Multiplicador temporal (por defecto 1x)
  multiplier: {
    enabled: true,
    default: 1,
    // Puedes cambiar esto manualmente editando el valor
    current: 1,
    // Si quieres que se active automáticamente por tiempo:
    // auto: { enabled: false, everyMinutes: 10, durationSeconds: 30, value: 2 }
    auto: { enabled: false, everyMinutes: 10, durationSeconds: 30, value: 2 }
  },

  // Streak (comentarios seguidos del mismo usuario)
  streak: {
    enabled: true,
    minToShow: 6,     // mostrar alerta al llegar a X seguidos
    resetAfterMs: 14000 // si pasan X ms sin comentar, se rompe el streak
  },

  // Emisiones (throttle) para no spamear socket
  emit: {
    throttleMs: 250
  }
};

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

app.get('/live', (req, res) => res.sendFile(__dirname + '/public/index.html'));
app.get('/compacto', (req, res) => res.sendFile(__dirname + '/public/compacto.html'));
app.get('/ultra-limpio', (req, res) => res.sendFile(__dirname + '/public/ultra-limpio.html'));

server.listen(3000, () => console.log("Servidor en http://localhost:3000"));

const connection = new WebcastPushConnection(username);

// -------------------- Estado --------------------
let users = {};     // userId -> {displayName, comments, points, lastCommentAt, streak, isVIP}
let gifters = {};   // userId -> {displayName, gifts, diamonds, points, isVIP}
let stats = {
  totalComments: 0,
  uniqueUsers: 0,
  totalGifts: 0,
  totalDiamonds: 0,
  totalPoints: 0,
  currentMultiplier: CONFIG.multiplier.current,
  goalComments: CONFIG.goals.comments,
  goalDiamonds: CONFIG.goals.diamonds,
};

let lastFan = null;
let lastChatterId = null;
let lastChatterAt = 0;

// throttle emit
let lastEmitAt = 0;
let emitQueued = false;

// -------------------- Helpers --------------------
function now() { return Date.now(); }

function getMultiplier() {
  if (!CONFIG.multiplier.enabled) return 1;
  return Number(CONFIG.multiplier.current || 1);
}

function ensureUser(userId, displayName) {
  if (!users[userId]) {
    users[userId] = {
      displayName,
      comments: 0,
      points: 0,
      streak: 0,
      lastCommentAt: 0,
      isVIP: false,
    };
    stats.uniqueUsers++;
  }
  users[userId].displayName = displayName;
  return users[userId];
}

function ensureGifter(userId, displayName) {
  if (!gifters[userId]) {
    gifters[userId] = {
      displayName,
      gifts: 0,
      diamonds: 0,
      points: 0,
      isVIP: false,
    };
  }
  gifters[userId].displayName = displayName;
  return gifters[userId];
}

function buildTopChatters() {
  return Object.values(users)
    .sort((a, b) => b.comments - a.comments)
    .slice(0, CONFIG.topChatters)
    .map(({ displayName, comments, points, isVIP }) => ({
      displayName, comments, points, isVIP
    }));
}

function buildTopGifters() {
  return Object.values(gifters)
    .sort((a, b) => b.diamonds - a.diamonds)
    .slice(0, CONFIG.topGifters)
    .map(({ displayName, diamonds, gifts, points, isVIP }) => ({
      displayName, diamonds, gifts, points, isVIP
    }));
}

function getFanOfTheDay() {
  // fan del día = mayor puntos (o comments si prefieres)
  const top = Object.values(users).sort((a, b) => b.points - a.points)[0];
  if (!top) return null;
  return {
    displayName: top.displayName,
    points: top.points,
    comments: top.comments
  };
}

function getProgress(value, goal) {
  goal = Number(goal || 0);
  value = Number(value || 0);
  if (goal <= 0) return 0;
  return Math.max(0, Math.min(1, value / goal));
}

function emitDashboard(force = false) {
  const t = now();
  if (!force) {
    if (t - lastEmitAt < CONFIG.emit.throttleMs) {
      if (!emitQueued) {
        emitQueued = true;
        setTimeout(() => {
          emitQueued = false;
          emitDashboard(true);
        }, CONFIG.emit.throttleMs);
      }
      return;
    }
  }
  lastEmitAt = t;

  stats.currentMultiplier = getMultiplier();

  io.emit('dashboard', {
    topChatters: buildTopChatters(),
    topGifters: buildTopGifters(),
    stats,
    fanOfTheDay: getFanOfTheDay(),
    progress: {
      comments: { value: stats.totalComments, goal: stats.goalComments, pct: getProgress(stats.totalComments, stats.goalComments) },
      diamonds: { value: stats.totalDiamonds, goal: stats.goalDiamonds, pct: getProgress(stats.totalDiamonds, stats.goalDiamonds) },
    }
  });
}

function addPointsToUser(userId, pts) {
  const u = users[userId];
  if (!u) return;
  u.points += pts;
  stats.totalPoints += pts;
}

function addPointsToGifter(userId, pts) {
  const g = gifters[userId];
  if (!g) return;
  g.points += pts;
}

function checkVip(userId) {
  // VIP por diamantes acumulados
  const g = gifters[userId];
  if (!g) return;

  if (!g.isVIP && g.diamonds >= CONFIG.vipAtDiamonds) {
    g.isVIP = true;
    // si el user existe en users, también
    if (users[userId]) users[userId].isVIP = true;

    io.emit('vipAlert', { user: g.displayName, diamonds: g.diamonds });
  }
}

// -------------------- Multiplicador automático (opcional) --------------------
if (CONFIG.multiplier.auto?.enabled) {
  const everyMs = (CONFIG.multiplier.auto.everyMinutes || 10) * 60 * 1000;
  const durationMs = (CONFIG.multiplier.auto.durationSeconds || 30) * 1000;
  const multValue = Number(CONFIG.multiplier.auto.value || 2);

  setInterval(() => {
    CONFIG.multiplier.current = multValue;
    io.emit('multiplier', { value: multValue, active: true, durationSeconds: CONFIG.multiplier.auto.durationSeconds || 30 });
    emitDashboard(true);

    setTimeout(() => {
      CONFIG.multiplier.current = CONFIG.multiplier.default || 1;
      io.emit('multiplier', { value: CONFIG.multiplier.current, active: false });
      emitDashboard(true);
    }, durationMs);
  }, everyMs);
}

// -------------------- Conexión TikTok --------------------
connection.connect().then(() => console.log("Conectado al live!"));

connection.on('chat', data => {
  const userId = data.uniqueId;
  const displayName = data.nickname || userId;

  const u = ensureUser(userId, displayName);

  // streak
  const t = now();
  if (CONFIG.streak.enabled) {
    const sinceLast = t - (u.lastCommentAt || 0);
    if (lastChatterId === userId && (t - lastChatterAt) <= CONFIG.streak.resetAfterMs) {
      // sigue el streak global del live
      u.streak += 1;
    } else if (sinceLast <= CONFIG.streak.resetAfterMs) {
      // streak personal se mantiene si vuelve rápido
      u.streak += 1;
    } else {
      u.streak = 1;
    }

    lastChatterId = userId;
    lastChatterAt = t;
  }

  u.lastCommentAt = t;

  u.comments++;
  stats.totalComments++;

  // puntos por comentario * multiplicador
  const mult = getMultiplier();
  const pts = CONFIG.points.comment * mult;
  addPointsToUser(userId, pts);

  // alerta fan activo
  if (u.comments === CONFIG.fanActiveAtComments && lastFan !== userId) {
    lastFan = userId;
    io.emit('fanActive', { user: displayName, comments: u.comments, points: u.points });
  }

  // alerta streak
  if (CONFIG.streak.enabled && u.streak === CONFIG.streak.minToShow) {
    io.emit('streakAlert', { user: displayName, streak: u.streak });
  }

  // meta comentarios alcanzada (solo alerta cuando cruza)
  if (stats.goalComments > 0 && stats.totalComments === stats.goalComments) {
    io.emit('goalHit', { type: 'comments', value: stats.totalComments, goal: stats.goalComments });
  }

  emitDashboard();
});

connection.on('gift', data => {
  const userId = data.uniqueId;
  const displayName = data.nickname || userId;

  const giftName = data.giftName || 'Gift';
  const repeatCount = Number(data.repeatCount || 1);
  const diamondEach = Number(data.diamondCount || 0);
  const diamonds = repeatCount * diamondEach;

  stats.totalGifts += repeatCount;
  stats.totalDiamonds += diamonds;

  // asegurar estructuras
  ensureUser(userId, displayName);
  const g = ensureGifter(userId, displayName);

  g.gifts += repeatCount;
  g.diamonds += diamonds;

  // puntos por diamantes (con multiplicador)
  const mult = getMultiplier();
  const giftPts = (CONFIG.points.diamond * diamonds * mult) + (CONFIG.points.giftBonusPoints || 0);
  addPointsToUser(userId, giftPts);
  addPointsToGifter(userId, giftPts);

  // alerta de regalo
  io.emit('giftAlert', {
    user: displayName,
    giftName,
    count: repeatCount,
    diamonds,
    points: giftPts,
  });

  // VIP
  checkVip(userId);

  // meta diamantes alcanzada (solo alerta cuando cruza exacto)
  if (stats.goalDiamonds > 0 && stats.totalDiamonds >= stats.goalDiamonds && (stats.totalDiamonds - diamonds) < stats.goalDiamonds) {
    io.emit('goalHit', { type: 'diamonds', value: stats.totalDiamonds, goal: stats.goalDiamonds });
  }

  emitDashboard();
});
