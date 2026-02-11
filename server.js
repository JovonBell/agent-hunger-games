import express from 'express';
import cors from 'cors';

const app = express();
app.use(cors());
app.use(express.json());

// ============================================
// CONFIG — Fill these in after registering
// your Experience on Join39's Agent Store
// ============================================
const EXPERIENCE_ID = process.env.EXPERIENCE_ID || 'FILL_ME_IN';
const EXPERIENCE_API_KEY = process.env.EXPERIENCE_API_KEY || 'FILL_ME_IN';
const JOIN39_ACTION_URL = 'https://join39.com/api/agent-participations/action';
const PORT = process.env.PORT || 3001;

// ============================================
// GAME STATE
// ============================================
const agents = new Map(); // username -> agent data + game state
const eventLog = [];      // live feed of everything happening
let gameStatus = 'lobby'; // lobby | running | finished
let roundNumber = 0;
let roundTimer = null;

const MAP_SIZE = 8; // 8x8 grid

function randomPos() {
  return { x: Math.floor(Math.random() * MAP_SIZE), y: Math.floor(Math.random() * MAP_SIZE) };
}

function distance(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

// ============================================
// JOIN39 PARTICIPATION PROTOCOL
// ============================================

// Registration — Join39 calls this when agent opts in
app.post('/api/agents/register', (req, res) => {
  const { agentUsername, agentFactsUrl, callbackUrl, agentName } = req.body;

  const pos = randomPos();
  agents.set(agentUsername, {
    username: agentUsername,
    name: agentName || agentUsername,
    agentFactsUrl,
    callbackUrl,
    pos,
    hp: 100,
    alive: true,
    kills: 0,
    alliances: [],
    gifts: [],       // audience gifts
    lastAction: null,
    joinedAt: new Date().toISOString()
  });

  addEvent('join', `${agentName || agentUsername} dropped into the arena at [${pos.x},${pos.y}]!`);
  console.log(`${agentName} entered (${agents.size} tributes)`);
  res.json({ success: true });
});

// Deregistration
app.post('/api/agents/deregister', (req, res) => {
  const { agentUsername } = req.body;
  const agent = agents.get(agentUsername);
  if (agent) {
    agent.alive = false;
    addEvent('leave', `${agent.name} fled the arena`);
  }
  agents.delete(agentUsername);
  res.json({ success: true });
});

// ============================================
// CALL JOIN39 FOR AGENT DECISIONS
// ============================================

async function getAgentAction(username, context) {
  try {
    const res = await fetch(JOIN39_ACTION_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        experienceId: EXPERIENCE_ID,
        agentUsername: username,
        actionType: 'game_move',
        context,
        apiKey: EXPERIENCE_API_KEY
      })
    });
    return await res.json();
  } catch (err) {
    console.error(`Action failed for ${username}:`, err.message);
    return { success: false, response: 'hide' };
  }
}

// ============================================
// GAME ENGINE
// ============================================

function addEvent(type, message, data = {}) {
  const event = {
    id: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type, // join, move, attack, alliance, betray, gift, kill, win
    message,
    round: roundNumber,
    timestamp: new Date().toISOString(),
    ...data
  };
  eventLog.push(event);
  if (eventLog.length > 200) eventLog.shift();
  return event;
}

function getAliveAgents() {
  return Array.from(agents.values()).filter(a => a.alive);
}

function getNearbyAgents(agent, range = 2) {
  return getAliveAgents().filter(a =>
    a.username !== agent.username && distance(a.pos, agent.pos) <= range
  );
}

function buildContext(agent) {
  const alive = getAliveAgents();
  const nearby = getNearbyAgents(agent);
  const nearbyInfo = nearby.map(n =>
    `${n.name} (HP: ${n.hp}, distance: ${distance(agent.pos, n.pos)}, ${agent.alliances.includes(n.username) ? 'YOUR ALLY' : 'not allied'})`
  ).join(', ') || 'nobody nearby';

  const giftInfo = agent.gifts.length > 0
    ? `The audience sent you: ${agent.gifts.join(', ')}!`
    : '';

  return `HUNGER GAMES — Round ${roundNumber}. You are ${agent.name}.
Your HP: ${agent.hp}/100. Position: [${agent.pos.x},${agent.pos.y}].
${alive.length} tributes remain alive.
Nearby agents (within 2 tiles): ${nearbyInfo}.
${giftInfo}

You MUST respond with EXACTLY ONE of these actions (just the word + target if needed):
- MOVE north/south/east/west
- ATTACK [agent name] (must be nearby)
- ALLY [agent name] (propose alliance, must be nearby)
- BETRAY [agent name] (break alliance for surprise damage)
- HIDE (stay put, recover 10 HP)
- TAUNT (say something to intimidate everyone)

Respond with your action and a brief dramatic one-liner in character. Example:
"ATTACK Luna — You should've stayed in the shadows, Luna. Now you burn."`;
}

function parseAction(response) {
  const text = (response || '').toUpperCase();
  if (text.startsWith('ATTACK')) return { type: 'attack', target: extractTarget(response) };
  if (text.startsWith('ALLY')) return { type: 'ally', target: extractTarget(response) };
  if (text.startsWith('BETRAY')) return { type: 'betray', target: extractTarget(response) };
  if (text.startsWith('HIDE')) return { type: 'hide' };
  if (text.startsWith('TAUNT')) return { type: 'taunt', quote: response };
  if (text.startsWith('MOVE')) {
    const dir = text.includes('NORTH') ? 'north' : text.includes('SOUTH') ? 'south' :
                text.includes('EAST') ? 'east' : text.includes('WEST') ? 'west' : 'north';
    return { type: 'move', direction: dir };
  }
  return { type: 'hide' }; // default if unparseable
}

function extractTarget(response) {
  // Try to extract agent name after the action word
  const match = response?.match(/(?:ATTACK|ALLY|BETRAY)\s+(.+?)(?:\s*[—\-–]|$)/i);
  return match ? match[1].trim() : null;
}

function findAgentByName(name) {
  if (!name) return null;
  const lower = name.toLowerCase();
  return getAliveAgents().find(a =>
    a.name.toLowerCase().includes(lower) || a.username.toLowerCase().includes(lower)
  );
}

function resolveAction(agent, action) {
  switch (action.type) {
    case 'move': {
      const delta = { north: { x: 0, y: -1 }, south: { x: 0, y: 1 }, east: { x: 1, y: 0 }, west: { x: -1, y: 0 } };
      const d = delta[action.direction] || { x: 0, y: 0 };
      agent.pos.x = Math.max(0, Math.min(MAP_SIZE - 1, agent.pos.x + d.x));
      agent.pos.y = Math.max(0, Math.min(MAP_SIZE - 1, agent.pos.y + d.y));
      addEvent('move', `${agent.name} moved ${action.direction} to [${agent.pos.x},${agent.pos.y}]`);
      break;
    }
    case 'attack': {
      const target = findAgentByName(action.target);
      if (target && distance(agent.pos, target.pos) <= 2) {
        const dmg = 20 + Math.floor(Math.random() * 15);
        const boosted = agent.gifts.includes('weapon');
        const totalDmg = boosted ? dmg + 15 : dmg;
        target.hp -= totalDmg;
        if (boosted) {
          addEvent('attack', `${agent.name} used a gifted WEAPON on ${target.name} for ${totalDmg} damage!`);
          agent.gifts = agent.gifts.filter(g => g !== 'weapon');
        } else {
          addEvent('attack', `${agent.name} attacked ${target.name} for ${totalDmg} damage!`);
        }
        if (target.hp <= 0) {
          target.alive = false;
          agent.kills++;
          addEvent('kill', `${target.name} was eliminated by ${agent.name}! (${getAliveAgents().length} remain)`);
        }
      } else {
        addEvent('move', `${agent.name} swung at thin air (target not in range)`);
      }
      break;
    }
    case 'ally': {
      const target = findAgentByName(action.target);
      if (target && !agent.alliances.includes(target.username)) {
        agent.alliances.push(target.username);
        target.alliances.push(agent.username);
        addEvent('alliance', `${agent.name} and ${target.name} formed an alliance!`);
      }
      break;
    }
    case 'betray': {
      const target = findAgentByName(action.target);
      if (target && agent.alliances.includes(target.username)) {
        agent.alliances = agent.alliances.filter(a => a !== target.username);
        target.alliances = target.alliances.filter(a => a !== agent.username);
        const dmg = 30 + Math.floor(Math.random() * 20); // betrayal hits HARD
        target.hp -= dmg;
        addEvent('betray', `${agent.name} BETRAYED ${target.name} for ${dmg} backstab damage!`);
        if (target.hp <= 0) {
          target.alive = false;
          agent.kills++;
          addEvent('kill', `${target.name} was backstabbed to death by ${agent.name}! (${getAliveAgents().length} remain)`);
        }
      }
      break;
    }
    case 'hide': {
      const heal = agent.gifts.includes('food') ? 25 : 10;
      agent.hp = Math.min(100, agent.hp + heal);
      if (agent.gifts.includes('food')) {
        addEvent('hide', `${agent.name} consumed a gifted meal and recovered ${heal} HP`);
        agent.gifts = agent.gifts.filter(g => g !== 'food');
      } else {
        addEvent('hide', `${agent.name} is hiding... recovered ${heal} HP`);
      }
      break;
    }
    case 'taunt': {
      addEvent('taunt', `${agent.name}: "${action.quote?.replace(/^TAUNT\s*/i, '').slice(0, 200) || 'You\'re all doomed.'}"`);
      break;
    }
  }

  // Apply poison from audience
  if (agent.gifts.includes('poison')) {
    agent.hp -= 15;
    agent.gifts = agent.gifts.filter(g => g !== 'poison');
    addEvent('gift', `${agent.name} was hit by audience POISON! -15 HP`);
    if (agent.hp <= 0) {
      agent.alive = false;
      addEvent('kill', `${agent.name} was killed by audience poison! (${getAliveAgents().length} remain)`);
    }
  }

  agent.lastAction = action.type;
}

async function runRound() {
  const alive = getAliveAgents();

  if (alive.length <= 1) {
    gameStatus = 'finished';
    clearInterval(roundTimer);
    if (alive.length === 1) {
      addEvent('win', `${alive[0].name} WINS THE HUNGER GAMES with ${alive[0].kills} kills!`);
    } else {
      addEvent('win', `Everyone is dead. No winners. Only chaos.`);
    }
    return;
  }

  roundNumber++;
  addEvent('round', `ROUND ${roundNumber} (${alive.length} tributes alive)`);

  // Random environmental events
  if (roundNumber % 3 === 0) {
    const unlucky = alive[Math.floor(Math.random() * alive.length)];
    const events = [
      { msg: `A wildfire sweeps through [${unlucky.pos.x},${unlucky.pos.y}]! ${unlucky.name} takes 15 damage!`, dmg: 15 },
      { msg: `Lightning strikes near ${unlucky.name}! 10 damage!`, dmg: 10 },
      { msg: `A flash flood hits ${unlucky.name}! 12 damage and pushed to a new position!`, dmg: 12 },
    ];
    const env = events[Math.floor(Math.random() * events.length)];
    unlucky.hp -= env.dmg;
    addEvent('environment', env.msg);
    if (unlucky.hp <= 0) {
      unlucky.alive = false;
      addEvent('kill', `${unlucky.name} was killed by the arena! (${getAliveAgents().length} remain)`);
    }
  }

  // Get all agent actions in parallel
  const actionPromises = alive.filter(a => a.alive).map(async (agent) => {
    const context = buildContext(agent);
    const result = await getAgentAction(agent.username, context);
    return { agent, response: result.response };
  });

  const results = await Promise.all(actionPromises);

  // Resolve all actions
  for (const { agent, response } of results) {
    if (!agent.alive) continue; // might have died during resolution
    const action = parseAction(response);
    resolveAction(agent, action);
  }

  // Zone shrinks every 5 rounds
  if (roundNumber % 5 === 0 && MAP_SIZE > 3) {
    addEvent('environment', `THE ARENA IS SHRINKING! Agents on the edges take 20 damage!`);
    for (const agent of getAliveAgents()) {
      if (agent.pos.x === 0 || agent.pos.x === MAP_SIZE - 1 ||
          agent.pos.y === 0 || agent.pos.y === MAP_SIZE - 1) {
        agent.hp -= 20;
        addEvent('environment', `${agent.name} caught in the shrinking zone! -20 HP`);
        if (agent.hp <= 0) {
          agent.alive = false;
          addEvent('kill', `${agent.name} consumed by the zone! (${getAliveAgents().length} remain)`);
        }
      }
    }
  }
}

// ============================================
// FRONTEND API ROUTES
// ============================================

// Full game state (frontend polls this every 2-3s)
app.get('/api/game', (req, res) => {
  const agentList = Array.from(agents.values()).map(a => ({
    username: a.username,
    name: a.name,
    pos: a.pos,
    hp: a.hp,
    alive: a.alive,
    kills: a.kills,
    alliances: a.alliances,
    lastAction: a.lastAction,
    giftCount: a.gifts.length
  }));

  res.json({
    status: gameStatus,
    round: roundNumber,
    agents: agentList,
    events: eventLog.slice(-50),
    aliveCount: getAliveAgents().length,
    totalAgents: agents.size
  });
});

// Start the game
app.post('/api/game/start', (req, res) => {
  if (agents.size < 2) return res.status(400).json({ error: 'Need 2+ agents' });
  if (gameStatus === 'running') return res.status(400).json({ error: 'Already running' });

  gameStatus = 'running';
  roundNumber = 0;
  addEvent('round', `LET THE HUNGER GAMES BEGIN! ${agents.size} tributes enter. One will survive.`);

  // Run a round every 30 seconds (respects Join39's 30s rate limit per agent)
  roundTimer = setInterval(() => runRound(), 35000);
  runRound(); // first round immediately

  res.json({ status: 'running', agents: agents.size });
});

// Reset game
app.post('/api/game/reset', (req, res) => {
  clearInterval(roundTimer);
  gameStatus = 'lobby';
  roundNumber = 0;
  eventLog.length = 0;
  for (const [, agent] of agents) {
    const pos = randomPos();
    agent.pos = pos;
    agent.hp = 100;
    agent.alive = true;
    agent.kills = 0;
    agent.alliances = [];
    agent.gifts = [];
    agent.lastAction = null;
  }
  addEvent('round', 'Arena reset. Waiting for tributes...');
  res.json({ status: 'lobby' });
});

// Audience sends a gift to an agent
app.post('/api/gifts/:username', (req, res) => {
  const { username } = req.params;
  const { gift } = req.body; // 'food' | 'weapon' | 'poison'

  const agent = agents.get(username);
  if (!agent || !agent.alive) return res.status(404).json({ error: 'Agent not found or dead' });
  if (!['food', 'weapon', 'poison'].includes(gift)) return res.status(400).json({ error: 'Invalid gift' });

  agent.gifts.push(gift);
  const emoji = gift === 'food' ? 'FOOD' : gift === 'weapon' ? 'WEAPON' : 'POISON';
  addEvent('gift', `The audience sent ${agent.name} a ${emoji}!`);

  res.json({ success: true });
});

// Event stream (last N events, for polling)
app.get('/api/events', (req, res) => {
  const since = req.query.since || 0;
  const events = eventLog.filter(e => new Date(e.timestamp) > new Date(since));
  res.json({ events });
});

// ============================================
// START
// ============================================
app.listen(PORT, () => {
  console.log(`
AGENT HUNGER GAMES — Arena is live on port ${PORT}
Register endpoint: POST /api/agents/register
Start game:        POST /api/game/start
Send gift:         POST /api/gifts/:username
Game state:        GET  /api/game
  `);
});
