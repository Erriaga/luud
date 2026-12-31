'use strict';

const { Pool } = require('pg');
const fs = require('fs/promises');
const fss = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;

// Diretório de fallback para arquivos JSON (desenvolvimento local sem DATABASE_URL)
const DATA_DIR = path.join(process.env.DATA_DIR || ROOT, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const MATCHES_FILE = path.join(DATA_DIR, 'matches.json');
// Mensagens privadas entre amigos (persistentes no fallback local)
const PRIVATE_MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');
const PAYMENTS_FILE = path.join(DATA_DIR, 'payments.json');
const LEAGUE_FILE = path.join(DATA_DIR, 'league.json');
// Progresso do jogador: moedas, XP, baú diário e missões (roadmap #6/#7)
const PROGRESS_FILE = path.join(DATA_DIR, 'progress.json');
// Torneios com horário marcado (roadmap #10)
const TOURNAMENTS_FILE = path.join(DATA_DIR, 'tournaments.json');

// Banco local embutido (SQLite do Node) usado no lugar dos arquivos JSON
// quando DATABASE_URL não está definido. Fica dentro de data/ e é ignorado
// pelo git; os JSONs continuam servindo apenas de semente inicial.
const LOCAL_DB_FILE = path.join(DATA_DIR, process.env.LOCAL_DB_FILE_NAME || 'luud-local.sqlite');
const JSON_DOC_FILES = [
  USERS_FILE,
  SESSIONS_FILE,
  MATCHES_FILE,
  PRIVATE_MESSAGES_FILE,
  PAYMENTS_FILE,
  LEAGUE_FILE,
  PROGRESS_FILE,
  TOURNAMENTS_FILE
];

let pool = null;
let dbAvailable = false; // true quando o banco externo respondeu bem alguma vez
let dbLastError = null;  // último erro do banco (usado no diagnóstico)
let sqliteDb = null;
let sqliteStatements = null;
let localStoreInitTried = false;
let localStoreError = null;
let sessionsPrunedTotal = 0;
let sessionsPrunedLast = null;

/* Contas de teste usadas pelo login de desenvolvimento (fora de produção) */
const DEV_TEST_ACCOUNTS = [
  { email: 'ifsp.raphael@gmail.com', plan: 'premium', name: 'RH' },
  { email: 'prof.rh19@gmail.com', plan: 'free', name: 'Prof. RH' }
];
const DEV_TEST_EMAILS = DEV_TEST_ACCOUNTS.map(account => account.email);

/* O banco externo é usado SEMPRE que DATABASE_URL estiver definida.
   Nunca caímos silenciosamente no JSON local quando ele está configurado:
   o JSON local não tem os dados de produção e zeraria listas
   (ex.: a lista de amigos), parecendo que o dado foi apagado. */
function dbIsConfigured() {
  return Boolean(process.env.DATABASE_URL);
}

function useDatabase() {
  return dbIsConfigured();
}

// Remove credenciais/host de mensagens de erro antes de expor/logar
function sanitizeDbErrorMessage(message) {
  const text = String(message || '').replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, 'postgres://<oculto>');
  return text.slice(0, 200);
}

// Registra o erro do banco e devolve a exceção para o chamador tratar
function recordDbError(error, context) {
  const safeMessage = sanitizeDbErrorMessage(error && error.message);
  dbLastError = {
    context: String(context || 'consulta ao banco').slice(0, 120),
    code: error && error.code ? String(error.code) : null,
    message: safeMessage,
    at: new Date().toISOString()
  };
  try {
    error.dbError = true;
    error.safeMessage = safeMessage;
  } catch (ignored) {
    // erro sem propriedades graváveis: segue o fluxo normal
  }
  console.error(`[banco] falha em ${dbLastError.context}:`, error && error.message);
  return error;
}

// Estado do banco para o endpoint de diagnóstico (/healthz)
function getDbStatus() {
  if (!dbIsConfigured()) initLocalStore();
  const storage = dbIsConfigured()
    ? 'postgres'
    : (sqliteDb ? 'sqlite' : 'json');
  return {
    configured: dbIsConfigured(),
    connected: dbIsConfigured() ? dbAvailable : Boolean(sqliteDb),
    driver: storage,
    storage,
    localStore: localStoreStatus(),
    sessions: {
      prunedTotal: sessionsPrunedTotal,
      lastPruneAt: sessionsPrunedLast
    },
    lastError: dbLastError
  };
}

function getPool() {
  if (!pool && process.env.DATABASE_URL) {
    try {
      pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        connectionTimeoutMillis: 10000
      });
      // O Pool reconecta sozinho; basta refletir o estado real no diagnóstico
      pool.on('connect', () => {
        dbAvailable = true;
      });
      pool.on('error', (error) => {
        recordDbError(error, 'pool');
      });
    } catch (error) {
      pool = null;
    }
  }
  return pool;
}

/* ------------------------------------------------------------------
   Armazenamento local (desenvolvimento sem DATABASE_URL)
   - PostgreSQL quando DATABASE_URL está definido
   - SQLite embutido (node:sqlite) quando disponível: transações ACID,
     WAL e persistência em arquivo único, sem instalar servidor
   - JSON apenas como último fallback (Node sem node:sqlite ou
     LUUD_LOCAL_STORE=json)
----------------------------------------------------------------- */
function localStorePreference() {
  return String(process.env.LUUD_LOCAL_STORE || '').trim().toLowerCase();
}

function docNameFor(filePath) {
  return path.basename(filePath);
}

function parseJsonText(content) {
  try {
    return JSON.parse(String(content || '').replace(/^\uFEFF/, '') || '{}');
  } catch (error) {
    return {};
  }
}

function localStoreStatements() {
  if (!sqliteDb) return null;
  if (!sqliteStatements) {
    sqliteStatements = {
      select: sqliteDb.prepare('SELECT data FROM documents WHERE name = ?'),
      upsert: sqliteDb.prepare(
        'INSERT INTO documents (name, data, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(name) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'
      ),
      count: sqliteDb.prepare('SELECT COUNT(*) AS total FROM documents')
    };
  }
  return sqliteStatements;
}

function initLocalStore() {
  if (useDatabase() || sqliteDb) return sqliteDb;
  if (localStoreInitTried) return null;
  localStoreInitTried = true;

  if (localStorePreference() === 'json') return null;

  try {
    // require tardio: em Node 20 o módulo não existe e o fallback JSON segue valendo
    const { DatabaseSync } = require('node:sqlite');
    fss.mkdirSync(DATA_DIR, { recursive: true });
    const candidate = new DatabaseSync(LOCAL_DB_FILE);
    candidate.exec('PRAGMA journal_mode = WAL;');
    candidate.exec('PRAGMA synchronous = NORMAL;');
    candidate.exec('PRAGMA busy_timeout = 5000;');
    candidate.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        name TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'local',
        result TEXT NOT NULL DEFAULT 'loss',
        player_score INTEGER NOT NULL DEFAULT 0,
        opponent_score INTEGER NOT NULL DEFAULT 0,
        opponent_name TEXT NOT NULL DEFAULT 'Oponente',
        match_seconds INTEGER,
        finished_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_matches_user_id ON matches(user_id);
      CREATE INDEX IF NOT EXISTS idx_matches_finished_at ON matches(finished_at);
      CREATE TABLE IF NOT EXISTS league_standings (
        user_id TEXT PRIMARY KEY,
        tier TEXT NOT NULL DEFAULT 'F',
        points INTEGER NOT NULL DEFAULT 0,
        wins INTEGER NOT NULL DEFAULT 0,
        losses INTEGER NOT NULL DEFAULT 0,
        series_wins INTEGER NOT NULL DEFAULT 0,
        series_losses INTEGER NOT NULL DEFAULT 0,
        promotion_pending INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `);
    sqliteDb = candidate;
    localStoreError = null;
  } catch (error) {
    sqliteDb = null;
    sqliteStatements = null;
    localStoreError = error && error.message ? error.message : 'node:sqlite indisponível';
  }
  return sqliteDb;
}

function localStoreStatus() {
  const preference = localStorePreference() || 'auto';
  if (sqliteDb) {
    let documents = 0;
    try {
      documents = Number(localStoreStatements().count.get().total) || 0;
    } catch (error) {
      // diagnóstico apenas: segue sem a contagem
    }
    return {
      driver: 'sqlite',
      file: path.relative(ROOT, LOCAL_DB_FILE).replace(/\\/g, '/'),
      journalMode: 'WAL',
      documents,
      preference,
      error: null
    };
  }
  return {
    driver: 'json',
    directory: path.relative(ROOT, DATA_DIR).replace(/\\/g, '/'),
    preference,
    error: localStoreError
  };
}

function seedLocalStoreFromJsonFiles() {
  const statements = localStoreStatements();
  if (!statements) return;
  const now = Date.now();
  for (const filePath of JSON_DOC_FILES) {
    const name = docNameFor(filePath);
    if (statements.select.get(name)) continue;
    let data = {};
    try {
      if (fss.existsSync(filePath)) {
        data = parseJsonText(fss.readFileSync(filePath, 'utf8'));
      }
    } catch (error) {
      data = {};
    }
    statements.upsert.run(name, JSON.stringify(data), now);
  }
  // Migrar league.json para a tabela league_standings (se existir)
  if (statements.select.get('league.json')) {
    try {
      const leagueData = parseJsonText(statements.select.get('league.json').data);
      const upsertLeague = sqliteDb.prepare(`
        INSERT INTO league_standings (user_id, tier, points, wins, losses, series_wins, series_losses, promotion_pending, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          tier = excluded.tier,
          points = excluded.points,
          wins = excluded.wins,
          losses = excluded.losses,
          series_wins = excluded.series_wins,
          series_losses = excluded.series_losses,
          promotion_pending = excluded.promotion_pending,
          updated_at = excluded.updated_at
      `);
      for (const [userId, standing] of Object.entries(leagueData)) {
        if (!standing) continue;
        upsertLeague.run(
          userId,
          standing.tier || 'F',
          Number(standing.points) || 0,
          Number(standing.wins) || 0,
          Number(standing.losses) || 0,
          Number(standing.seriesWins) || 0,
          Number(standing.seriesLosses) || 0,
          standing.promotionPending ? 1 : 0,
          standing.updatedAt || new Date().toISOString()
        );
      }
    } catch (e) {
      console.warn('[sqlite] falha ao migrar league.json para league_standings:', e.message);
    }
  }
}

async function readJsonFileFromDisk(filePath) {
  try {
    const content = await fs.readFile(filePath, 'utf8');
    return parseJsonText(content);
  } catch (error) {
    return {};
  }
}

async function readJsonFile(filePath) {
  const statements = localStoreStatements();
  if (statements) {
    const name = docNameFor(filePath);
    const row = statements.select.get(name);
    if (row) return parseJsonText(row.data);
    const seeded = await readJsonFileFromDisk(filePath);
    statements.upsert.run(name, JSON.stringify(seeded), Date.now());
    return seeded;
  }
  return readJsonFileFromDisk(filePath);
}

// Fila de escrita por arquivo: garante que duas gravações simultâneas
// (por exemplo, os dois jogadores de uma partida da Liga) não se sobreponham.
const jsonWriteQueues = new Map();

// Escrita atômica: usa um arquivo temporário exclusivo e renomeia por último
async function writeJsonFileToDisk(filePath, data) {
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(data, null, 2), 'utf8');
    await fs.rename(temporary, filePath);
  } finally {
    try {
      await fs.unlink(temporary);
    } catch (error) {
      // o arquivo temporário já foi renomeado: nada a fazer
    }
  }
}

async function writeJsonFileNow(filePath, data) {
  const statements = localStoreStatements();
  if (statements) {
    statements.upsert.run(docNameFor(filePath), JSON.stringify(data), Date.now());
    return;
  }
  await writeJsonFileToDisk(filePath, data);
}

async function writeJsonFile(filePath, data) {
  const previous = jsonWriteQueues.get(filePath) || Promise.resolve();
  const run = previous.then(() => writeJsonFileNow(filePath, data));
  // A fila continua viva mesmo se uma escrita falhar
  jsonWriteQueues.set(filePath, run.catch(() => {}));
  return run;
}

// Lê, altera e grava um arquivo JSON em sequência (sem perder alterações
// concorrentes: a leitura e a gravação ficam na mesma fila de escrita).
async function updateJsonFile(filePath, updater) {
  const previous = jsonWriteQueues.get(filePath) || Promise.resolve();
  const run = previous.then(async () => {
    const current = await readJsonFile(filePath);
    const next = await updater(current);
    await writeJsonFileNow(filePath, next);
    return next;
  });
  jsonWriteQueues.set(filePath, run.catch(() => {}));
  return run;
}

function readJsonFileSync(filePath) {
  const statements = localStoreStatements();
  if (statements) {
    const row = statements.select.get(docNameFor(filePath));
    if (row) return parseJsonText(row.data);
  }
  try {
    const content = String(fss.readFileSync(filePath, 'utf8') || '').replace(/^\uFEFF/, '');
    return JSON.parse(content || '{}');
  } catch (error) {
    return {};
  }
}

/* ------------------------------------------------------------------
   Esquema do banco de dados
------------------------------------------------------------------ */
async function ensureDatabaseSchema() {
  const p = getPool();
  if (!p) return;

  dbLastError = null;

  // Cada tabela é criada por conta própria: uma tabela que falha não pode
  // derrubar o site inteiro (e sim aparecer no log/diagnóstico).
  let schemaProblems = 0;
  const createTable = async (label, sql) => {
    try {
      await p.query(sql);
      return true;
    } catch (error) {
      schemaProblems += 1;
      console.warn(`[banco] não foi possível preparar a tabela "${label}":`, error.message);
      recordDbError(error, `schema:${label}`);
      return false;
    }
  };

  try {
    // Tabelas essenciais: sem elas o servidor não funciona
    const usersReady = await createTable('users', `
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        display_name TEXT,
        player_name TEXT,
        player_name_customized BOOLEAN DEFAULT FALSE,
        avatar_url TEXT DEFAULT '',
        bio TEXT DEFAULT '',
        google_sub TEXT DEFAULT '',
        picture TEXT DEFAULT '',
        primary_color TEXT DEFAULT '#0096ff',
        secondary_color TEXT DEFAULT '#00a86b',
        tertiary_color TEXT DEFAULT '#ef233c',
        colors_customized BOOLEAN DEFAULT FALSE,
        is_paid BOOLEAN DEFAULT FALSE,
        plan TEXT DEFAULT 'free',
        message_notifications_enabled BOOLEAN DEFAULT TRUE,
        paid_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);

    const sessionsReady = await createTable('sessions', `
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at BIGINT NOT NULL
      );
    `);

    if (!usersReady || !sessionsReady) {
      throw new Error('Tabelas essenciais (users/sessions) não puderam ser criadas.');
    }

    // Migra bancos antigos: cores do perfil e flag de conta paga
    try {
      await p.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS primary_color TEXT DEFAULT '#0096ff';`);
      await p.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS secondary_color TEXT DEFAULT '#00a86b';`);
      await p.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS tertiary_color TEXT DEFAULT '#ef233c';`);
      await p.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS colors_customized BOOLEAN DEFAULT FALSE;`);
      await p.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_paid BOOLEAN DEFAULT FALSE;`);
      await p.query(`ALTER TABLE users ALTER COLUMN primary_color SET DEFAULT '#0096ff';`);
      await p.query(`ALTER TABLE users ALTER COLUMN secondary_color SET DEFAULT '#00a86b';`);
      await p.query(`ALTER TABLE users ALTER COLUMN tertiary_color SET DEFAULT '#ef233c';`);
      await p.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plan TEXT DEFAULT 'free';`);
      await p.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS message_notifications_enabled BOOLEAN DEFAULT TRUE;`);
      await p.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP;`);
      await p.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS player_name_customized BOOLEAN DEFAULT FALSE;`);
    } catch (migrationError) {
      console.warn('Não foi possível migrar as cores do perfil:', migrationError.message);
    }

    // Tabela de cobranças Pix (pagamento único da Conta Premium e
    // pacotes de Cristais da loja)
    await createTable('payments', `
      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        gateway TEXT DEFAULT 'pix',
        amount NUMERIC DEFAULT 0,
        status TEXT DEFAULT 'pending',
        gateway_ref TEXT DEFAULT '',
        copy_paste TEXT DEFAULT '',
        qr_code TEXT DEFAULT '',
        product_type TEXT DEFAULT 'premium',
        product_id TEXT DEFAULT '',
        product_amount INTEGER NOT NULL DEFAULT 0,
        delivered_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        expires_at TIMESTAMP DEFAULT NOW(),
        paid_at TIMESTAMP
      );
    `);

    // Migra bancos antigos: produtos da loja e marca de entrega
    try {
      await p.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS product_type TEXT DEFAULT 'premium';`);
      await p.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS product_id TEXT DEFAULT '';`);
      await p.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS product_amount INTEGER NOT NULL DEFAULT 0;`);
      await p.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP;`);
    } catch (migrationError) {
      console.warn('Não foi possível migrar a tabela de pagamentos:', migrationError.message);
    }

    await createTable('matches', `
      CREATE TABLE IF NOT EXISTS matches (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        mode TEXT NOT NULL DEFAULT 'local',
        result TEXT NOT NULL DEFAULT 'loss',
        player_score INTEGER NOT NULL DEFAULT 0,
        opponent_score INTEGER NOT NULL DEFAULT 0,
        opponent_name TEXT NOT NULL DEFAULT 'Oponente',
        match_seconds INTEGER,
        finished_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await createTable('friends', `
      CREATE TABLE IF NOT EXISTS friends (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        friend_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT NOW(),
        PRIMARY KEY (user_id, friend_id)
      );
    `);

    // Classificação da Liga: tier, pontos e situação da melhor de 3
    await createTable('league_standings', `
      CREATE TABLE IF NOT EXISTS league_standings (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        tier TEXT NOT NULL DEFAULT 'F',
        points INTEGER NOT NULL DEFAULT 0,
        wins INTEGER NOT NULL DEFAULT 0,
        losses INTEGER NOT NULL DEFAULT 0,
        series_wins INTEGER NOT NULL DEFAULT 0,
        series_losses INTEGER NOT NULL DEFAULT 0,
        promotion_pending BOOLEAN DEFAULT FALSE,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await createTable('friend_requests', `
      CREATE TABLE IF NOT EXISTS friend_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    // Mensagens privadas persistentes entre amigos. O texto do usuário
    // nunca é traduzido: o cliente o exibe exatamente como foi enviado.
    await createTable('private_messages', `
      CREATE TABLE IF NOT EXISTS private_messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        read_at TIMESTAMPTZ
      );
    `);

    // Torneios com horário marcado (roadmap #10): inscrições, chaveamento
    // e estado de cada edição (scheduled/running/finished).
    await createTable('tournament_editions', `
      CREATE TABLE IF NOT EXISTS tournament_editions (
        id TEXT PRIMARY KEY,
        tournament_id TEXT NOT NULL,
        starts_at TIMESTAMP NOT NULL,
        status TEXT NOT NULL DEFAULT 'scheduled',
        state JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);

    // Progresso do jogador: moedas, XP, baú diário e missões (roadmap #6/#7)
    await createTable('player_progress', `
      CREATE TABLE IF NOT EXISTS player_progress (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        coins INTEGER NOT NULL DEFAULT 0,
        xp INTEGER NOT NULL DEFAULT 0,
        daily_streak INTEGER NOT NULL DEFAULT 0,
        last_daily_claim_date DATE,
        daily_claims JSONB NOT NULL DEFAULT '{}'::jsonb,
        mission_state JSONB NOT NULL DEFAULT '{}'::jsonb,
        processed_match_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        matches_played INTEGER NOT NULL DEFAULT 0,
        wins INTEGER NOT NULL DEFAULT 0,
        season_id TEXT,
        season_xp INTEGER NOT NULL DEFAULT 0,
        season_claims JSONB NOT NULL DEFAULT '[]'::jsonb,
        streak_freezes INTEGER NOT NULL DEFAULT 0,
        compensation_tokens INTEGER NOT NULL DEFAULT 0,
        xp_boost_until TIMESTAMP,
        crystals INTEGER NOT NULL DEFAULT 0,
        shop_state JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);

    // Migra bancos antigos: colunas novas do progresso do jogador
    try {
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS coins INTEGER NOT NULL DEFAULT 0;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS xp INTEGER NOT NULL DEFAULT 0;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS daily_streak INTEGER NOT NULL DEFAULT 0;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS last_daily_claim_date DATE;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS daily_claims JSONB NOT NULL DEFAULT '{}'::jsonb;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS mission_state JSONB NOT NULL DEFAULT '{}'::jsonb;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS processed_match_ids JSONB NOT NULL DEFAULT '[]'::jsonb;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS matches_played INTEGER NOT NULL DEFAULT 0;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS wins INTEGER NOT NULL DEFAULT 0;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS season_id TEXT;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS season_xp INTEGER NOT NULL DEFAULT 0;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS season_claims JSONB NOT NULL DEFAULT '[]'::jsonb;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS streak_freezes INTEGER NOT NULL DEFAULT 0;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS compensation_tokens INTEGER NOT NULL DEFAULT 0;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS xp_boost_until TIMESTAMP;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS crystals INTEGER NOT NULL DEFAULT 0;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS shop_state JSONB NOT NULL DEFAULT '{}'::jsonb;`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW();`);
      await p.query(`ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW();`);
    } catch (migrationError) {
      console.warn('Não foi possível migrar player_progress:', migrationError.message);
    }

    // Migra bancos antigos: finished_at era TIMESTAMP (sem fuso), o que desloca a data da partida
    try {
      await p.query(`
        DO $$ BEGIN
          IF (SELECT data_type FROM information_schema.columns WHERE table_name = 'matches' AND column_name = 'finished_at') = 'timestamp without time zone' THEN
            ALTER TABLE matches ALTER COLUMN finished_at TYPE TIMESTAMPTZ USING finished_at AT TIME ZONE 'UTC';
          END IF;
        END $$;
      `);
    } catch (migrationError) {
      console.warn('Não foi possível migrar matches.finished_at:', migrationError.message);
    }

    // Duração da partida em segundos (exibida no histórico)
    try {
      await p.query(`ALTER TABLE matches ADD COLUMN IF NOT EXISTS match_seconds INTEGER;`);
    } catch (migrationError) {
      console.warn('Não foi possível migrar matches.match_seconds:', migrationError.message);
    }

    try {
      await p.query(`CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);`);
      await p.query(`CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);`);
      await p.query(`CREATE INDEX IF NOT EXISTS idx_matches_user_id ON matches(user_id);`);
      await p.query(`CREATE INDEX IF NOT EXISTS idx_friends_user_id ON friends(user_id);`);
      await p.query(`CREATE INDEX IF NOT EXISTS idx_friends_friend_id ON friends(friend_id);`);
      await p.query(`CREATE INDEX IF NOT EXISTS idx_friend_requests_from ON friend_requests(from_user_id);`);
      await p.query(`CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests(to_user_id);`);
      await p.query(`CREATE INDEX IF NOT EXISTS idx_friend_requests_status ON friend_requests(status);`);
      await p.query(`CREATE INDEX IF NOT EXISTS idx_private_messages_sender ON private_messages(sender_id);`);
      await p.query(`CREATE INDEX IF NOT EXISTS idx_private_messages_recipient ON private_messages(recipient_id);`);
      await p.query(`CREATE INDEX IF NOT EXISTS idx_private_messages_created ON private_messages(created_at DESC);`);
    } catch (indexError) {
      console.warn('Não foi possível criar os índices do banco:', indexError.message);
    }

    // Histórico: remove partidas contra a CPU e registros com mais de 180 dias
    try {
      await p.query(`
        DELETE FROM matches
        WHERE mode = 'local'
           OR LOWER(TRIM(opponent_name)) = 'cpu'
           OR finished_at < NOW() - INTERVAL '180 days'
      `);
    } catch (cleanupError) {
      console.warn('Não foi possível limpar o histórico antigo de partidas:', cleanupError.message);
    }

    dbAvailable = true;
    // Só limpa o último erro se nenhuma tabela deu problema
    if (!schemaProblems) dbLastError = null;
    console.log('Banco de dados externo conectado com sucesso.');
    if (schemaProblems) {
      console.warn(`[banco] ${schemaProblems} tabela(s) não puderam ser verificadas. Veja /healthz para o detalle.`);
    }
  } catch (error) {
    // Não abandona o pool: ele reconecta sozinho nas próximas tentativas.
    // Registra o erro para o diagnóstico (/healthz).
    dbAvailable = false;
    recordDbError(error, 'ensureDatabaseSchema');
    console.warn('AVISO: Não foi possível preparar o banco de dados externo (DATABASE_URL).');
    console.warn('O servidor NÃO usará os arquivos JSON locais enquanto DATABASE_URL estiver definido,');
    console.warn('porque eles não contêm os dados de produção (a lista de amigos apareceria vazia).');
  }
}

/* ------------------------------------------------------------------
   Inicialização
------------------------------------------------------------------ */
async function ensureDataFiles() {
  if (process.env.DATABASE_URL) {
    // Tenta algumas vezes: em deploys o banco pode demorar alguns segundos
    for (let attempt = 1; attempt <= 3; attempt++) {
      await ensureDatabaseSchema();
      if (dbAvailable) break;
      if (attempt < 3) {
        console.warn(`Tentativa ${attempt} de conectar ao banco falhou. Tentando de novo...`);
        await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
      }
    }
  }
  // Sem DATABASE_URL o servidor usa o banco local (SQLite embutido) com
  // os arquivos JSON apenas como semente inicial.
  await fs.mkdir(DATA_DIR, { recursive: true });
  initLocalStore();
  if (!fss.existsSync(USERS_FILE)) await fs.writeFile(USERS_FILE, JSON.stringify({}, null, 2), 'utf8');
  if (!fss.existsSync(SESSIONS_FILE)) await fs.writeFile(SESSIONS_FILE, JSON.stringify({}, null, 2), 'utf8');
  if (!fss.existsSync(MATCHES_FILE)) await fs.writeFile(MATCHES_FILE, JSON.stringify({}, null, 2), 'utf8');
  if (!fss.existsSync(PRIVATE_MESSAGES_FILE)) await fs.writeFile(PRIVATE_MESSAGES_FILE, JSON.stringify({ messages: [] }, null, 2), 'utf8');
  if (!fss.existsSync(PAYMENTS_FILE)) await fs.writeFile(PAYMENTS_FILE, JSON.stringify({}, null, 2), 'utf8');
  if (!fss.existsSync(LEAGUE_FILE)) await fs.writeFile(LEAGUE_FILE, JSON.stringify({}, null, 2), 'utf8');
  if (!fss.existsSync(PROGRESS_FILE)) await fs.writeFile(PROGRESS_FILE, JSON.stringify({}, null, 2), 'utf8');
  if (!fss.existsSync(TOURNAMENTS_FILE)) await fs.writeFile(TOURNAMENTS_FILE, JSON.stringify({}, null, 2), 'utf8');
  seedLocalStoreFromJsonFiles();

  // Histórico local: remove partidas contra a CPU e registros com mais de 180 dias
  if (!process.env.DATABASE_URL) {
    try {
      const matches = asMatchStore(await readJsonFile(MATCHES_FILE));
      const cutoff = Date.now() - MATCH_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
      let changed = false;
      for (const userId of Object.keys(matches)) {
        if (!Array.isArray(matches[userId])) continue;
        const filtered = matches[userId].filter(
          item => !isCpuMatchRecord(item) && isFreshMatchRecord(item, cutoff)
        );
        if (filtered.length !== matches[userId].length) {
          matches[userId] = filtered;
          changed = true;
        }
      }
      if (changed) await writeJsonFile(MATCHES_FILE, matches);
    } catch (error) {
      console.warn('Não foi possível limpar o histórico antigo de partidas:', error.message);
    }
  }

  // Sessões de testes antigas não precisam de limpeza manual: remove as
  // expiradas já na inicialização (e periodicamente no servidor).
  try {
    await pruneExpiredSessions();
  } catch (error) {
    console.warn('Não foi possível limpar sessões expiradas:', error.message);
  }
}

/* ------------------------------------------------------------------
   Normalização de usuário
------------------------------------------------------------------ */
/* Cores padrão do perfil (primária, secundária e terciária) */
const DEFAULT_PRIMARY_COLOR = '#0096ff';   // Azul
const DEFAULT_SECONDARY_COLOR = '#00a86b'; // Verde
const DEFAULT_TERTIARY_COLOR = '#ef233c';  // Vermelho

/* Contas que já nascem com o plano pago liberado (usadas em testes) */
const PAID_TEST_EMAILS = ['ifsp.raphael@gmail.com'];

/* Planos disponíveis: 'free' (padrão) e 'premium' (pagamento único vitalício) */
const PLAN_FREE = 'free';
const PLAN_PREMIUM = 'premium';

function isPaidEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  return PAID_TEST_EMAILS.includes(value);
}

function normalizePlan(plan, isPaid) {
  const value = String(plan || '').trim().toLowerCase();
  if (value === PLAN_PREMIUM) return PLAN_PREMIUM;
  return isPaid ? PLAN_PREMIUM : PLAN_FREE;
}

function normalizeHexColorValue(value, fallback) {
  const hex = String(value || '').trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(hex) ? hex : fallback;
}

/**
 * Nome exibido no site: sempre o NICKNAME (apelido).
 * Contas antigas podem ter o nome completo no campo player_name
 * (gerado automaticamente a partir do Google): nesse caso o apelido
 * usado é o prefixo do e-mail.
 * Quando o jogador escolhe o próprio nickname (contas Premium), a
 * flag "customized" garante que ele seja preservado como é.
 */
function nicknameFrom(playerName, displayName, email, customized) {
  const nick = String(playerName || '').trim();
  const display = String(displayName || '').trim();
  const prefix = String(email || '').split('@')[0].trim();
  if (customized && nick) return nick;
  if (nick && nick !== display) return nick;
  return prefix || nick || display;
}

/**
 * Cores do perfil: enquanto o jogador não salvar as próprias
 * preferências, valem sempre os padrões (Azul, Verde e Vermelho).
 */
function profileColorsFor(user) {
  const customized = Boolean(user && user.colorsCustomized);
  return {
    primaryColor: customized
      ? normalizeHexColorValue(user.primaryColor, DEFAULT_PRIMARY_COLOR)
      : DEFAULT_PRIMARY_COLOR,
    secondaryColor: customized
      ? normalizeHexColorValue(user.secondaryColor, DEFAULT_SECONDARY_COLOR)
      : DEFAULT_SECONDARY_COLOR,
    tertiaryColor: customized
      ? normalizeHexColorValue(user.tertiaryColor, DEFAULT_TERTIARY_COLOR)
      : DEFAULT_TERTIARY_COLOR
  };
}

function normalizeUserFromDb(row) {
  if (!row) return null;
  const colors = profileColorsFor({
    colorsCustomized: row.colors_customized === true,
    primaryColor: row.primary_color,
    secondaryColor: row.secondary_color,
    tertiaryColor: row.tertiary_color
  });
  const paid = row.is_paid === true || row.plan === PLAN_PREMIUM || isPaidEmail(row.email);
  const rowDisplayName = row.display_name || row.displayName || row.email.split('@')[0];
  const rowPlayerName = row.player_name || row.playerName || rowDisplayName;
  return {
    id: row.id,
    email: row.email,
    displayName: rowDisplayName,
    playerName: nicknameFrom(rowPlayerName, rowDisplayName, row.email, row.player_name_customized === true),
    playerNameCustomized: row.player_name_customized === true,
    avatarUrl: row.avatar_url || row.avatarUrl || '',
    bio: row.bio || '',
    googleSub: row.google_sub || '',
    picture: row.picture || '',
    primaryColor: colors.primaryColor,
    secondaryColor: colors.secondaryColor,
    tertiaryColor: colors.tertiaryColor,
    colorsCustomized: row.colors_customized === true,
    isPaid: paid,
    plan: normalizePlan(row.plan, paid),
    messageNotificationsEnabled: row.message_notifications_enabled !== false,
    paidAt: row.paid_at ? new Date(row.paid_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString()
  };
}

function normalizeUser(user) {
  const colors = profileColorsFor(user);
  const paid = user.isPaid === true || user.plan === PLAN_PREMIUM || isPaidEmail(user.email);
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName || user.email.split('@')[0],
    playerName: nicknameFrom(user.playerName, user.displayName, user.email, user.playerNameCustomized === true),
    playerNameCustomized: user.playerNameCustomized === true,
    avatarUrl: user.avatarUrl || '',
    bio: user.bio || '',
    googleSub: user.googleSub || '',
    picture: user.picture || '',
    primaryColor: colors.primaryColor,
    secondaryColor: colors.secondaryColor,
    tertiaryColor: colors.tertiaryColor,
    colorsCustomized: Boolean(user.colorsCustomized),
    isPaid: paid,
    plan: normalizePlan(user.plan, paid),
    messageNotificationsEnabled: user.messageNotificationsEnabled !== false,
    paidAt: user.paidAt || null,
    friends: Array.isArray(user.friends) ? user.friends : [],
    friendRequestsSent: Array.isArray(user.friendRequestsSent) ? user.friendRequestsSent : [],
    friendRequestsReceived: Array.isArray(user.friendRequestsReceived) ? user.friendRequestsReceived : [],
    createdAt: user.createdAt || new Date().toISOString(),
    updatedAt: user.updatedAt || new Date().toISOString()
  };
}

/* ------------------------------------------------------------------
   Perfil público de usuário (para mensagens do WebSocket)
   O nome exibido é sempre o NICKNAME (apelido), nunca o nome completo.
------------------------------------------------------------------ */
async function getUserProfile(uid) {
  if (!uid) return null;
  const user = await getUserById(uid);
  if (!user) return null;
  const nickname = nicknameFrom(user.playerName, user.displayName, user.email, user.playerNameCustomized);
  return {
    id: user.id,
    uid: user.id,
    name: nickname,
    email: user.email,
    picture: user.picture || user.avatarUrl || '',
    playerName: nickname,
    primaryColor: user.primaryColor,
    secondaryColor: user.secondaryColor,
    tertiaryColor: user.tertiaryColor,
    isPaid: user.isPaid === true
  };
}

/* ------------------------------------------------------------------
   Usuários
------------------------------------------------------------------ */
async function getUserById(id) {
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query('SELECT * FROM users WHERE id = $1', [id]);
      return result.rows[0] ? normalizeUserFromDb(result.rows[0]) : null;
    } catch (error) {
      throw recordDbError(error, "getUserById");
    }
  }
  const users = await readJsonFile(USERS_FILE);
  const user = users[id];
  return user ? normalizeUser(user) : null;
}

async function getUserByEmail(email) {
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email]);
      return result.rows[0] ? normalizeUserFromDb(result.rows[0]) : null;
    } catch (error) {
      throw recordDbError(error, "getUserByEmail");
    }
  }
  const users = await readJsonFile(USERS_FILE);
  for (const id of Object.keys(users)) {
    if (String(users[id].email || '').toLowerCase() === String(email || '').toLowerCase()) {
      return normalizeUser(users[id]);
    }
  }
  return null;
}

async function searchUsersByQuery(query, excludeUserId) {
  const qLower = String(query || '').trim().toLowerCase();
  if (!qLower) return null;

  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `SELECT * FROM users 
         WHERE id <> $1 
           AND (
             LOWER(email) = LOWER($2)
             OR LOWER(player_name) = LOWER($2)
             OR LOWER(display_name) = LOWER($2)
             OR LOWER(player_name) LIKE LOWER($3)
             OR LOWER(display_name) LIKE LOWER($3)
             OR LOWER(email) LIKE LOWER($3)
           )
         ORDER BY CASE
           WHEN LOWER(email) = LOWER($2) THEN 0
           WHEN LOWER(player_name) = LOWER($2) THEN 1
           WHEN LOWER(display_name) = LOWER($2) THEN 2
           ELSE 3
         END
         LIMIT 1`,
        [excludeUserId, qLower, `%${qLower}%`]
      );
      return result.rows[0] ? normalizeUserFromDb(result.rows[0]) : null;
    } catch (error) {
      throw recordDbError(error, "searchUsersByQuery");
    }
  }

  const users = await readJsonFile(USERS_FILE);
  let target = null;
  for (const id of Object.keys(users)) {
    if (id === excludeUserId) continue;
    if (String(users[id].email || '').toLowerCase() === qLower) { target = users[id]; break; }
  }
  if (!target) {
    for (const id of Object.keys(users)) {
      if (id === excludeUserId) continue;
      const u = users[id];
      const player = String(u.playerName || '').toLowerCase();
      const display = String(u.displayName || '').toLowerCase();
      if (player === qLower || display === qLower) { target = u; break; }
    }
  }
  if (!target) {
    for (const id of Object.keys(users)) {
      if (id === excludeUserId) continue;
      const u = users[id];
      const player = String(u.playerName || '').toLowerCase();
      const display = String(u.displayName || '').toLowerCase();
      const email = String(u.email || '').toLowerCase();
      if (player.includes(qLower) || display.includes(qLower) || email.includes(qLower)) { target = u; break; }
    }
  }
  return target ? normalizeUser(target) : null;
}

async function createOrUpdateUserFromGoogle(payload) {
  const userId = payload.sub || payload.email;
  const now = new Date().toISOString();
  const email = payload.email;
  const displayName = payload.name || email.split('@')[0];
  const picture = payload.picture || '';
  // O NICKNAME do jogo é o prefixo do e-mail (ex.: "ifsp.raphael").
  // O nome e sobrenome do Google ficam só em display_name e nunca são exibidos.
  const nickname = email.split('@')[0];

  if (useDatabase()) {
    try {
      const p = getPool();
      // Procura a conta pelo id do Google, pelo e-mail ou pelo google_sub.
      // Se a conta já existir com outro id (ex.: id antigo = e-mail), usamos
      // o id que já está no banco: é ele que guarda as friendships,
      // as sessões e o histórico. Trocar o id apagaria a lista de amigos.
      const existing = await p.query(
        `SELECT * FROM users
         WHERE id = $1
            OR LOWER(email) = LOWER($2)
            OR ($3 <> '' AND google_sub = $3)
         ORDER BY CASE WHEN id = $1 THEN 0 WHEN LOWER(email) = LOWER($2) THEN 1 ELSE 2 END
         LIMIT 1`,
        [userId, email, payload.sub || '']
      );

      if (existing.rows.length > 0) {
        const u = existing.rows[0];
        const existingId = u.id;
        // Mantém o nickname escolhido pelo jogador; se ele ainda for o nome
        // completo do Google (gerado automaticamente), troca pelo prefixo do e-mail.
        const currentPlayerName = u.player_name || '';
        const customized = u.player_name_customized === true;
        const playerName = (customized || (currentPlayerName && currentPlayerName !== (u.display_name || '')))
          ? currentPlayerName
          : nickname;
        await p.query(
          // NULLIF protege contra strings vazias vindas do payload de login:
          // sem isso, um login sem foto apagava a foto já salva da conta.
          `UPDATE users SET email = $1, display_name = COALESCE(NULLIF($2, ''), display_name), player_name = $3, picture = COALESCE(NULLIF($4, ''), picture), google_sub = COALESCE(NULLIF($5, ''), google_sub), updated_at = $6 WHERE id = $7`,
          [email, displayName, playerName, picture, payload.sub || '', now, existingId]
        );
        const row = await p.query('SELECT * FROM users WHERE id = $1', [existingId]);
        const updated = normalizeUserFromDb(row.rows[0]);
        if (existingId !== userId) {
          console.log(`[banco] conta ${email} encontrada com id ${existingId} (id do Google: ${userId}). Mantido o id original.`);
        }
        return updated;
      } else {
        await p.query(
          `INSERT INTO users (id, email, display_name, player_name, avatar_url, bio, google_sub, picture, created_at, updated_at) VALUES ($1, $2, $3, $4, '', '', $5, $6, $7, $8)`,
          [userId, email, displayName, nickname, payload.sub || '', picture, now, now]
        );
        const row = await p.query('SELECT * FROM users WHERE id = $1', [userId]);
        return normalizeUserFromDb(row.rows[0]);
      }
    } catch (error) {
      throw recordDbError(error, "createOrUpdateUserFromGoogle");
    }
  }

  // Fallback JSON: procura a conta pelo id, e-mail ou google_sub, igual ao
  // caminho PostgreSQL. Sem isso, um login de desenvolvimento por e-mail
  // criava uma conta duplicada e perdia amigos/plano do perfil existente.
  const users = await readJsonFile(USERS_FILE);
  const lookupEmail = String(email || '').toLowerCase();
  const googleSub = String(payload.sub || '');
  const isDevLogin = googleSub.startsWith('dev:');
  const keys = Object.keys(users);
  let resolvedId = '';
  if (!isDevLogin && users[userId]) {
    resolvedId = userId;
  }
  if (!resolvedId && lookupEmail) {
    // Em login de desenvolvimento prefere a conta real (id do Google) à
    // conta antiga "dev:..." de mesmo e-mail, para preservar amigos e plano.
    resolvedId = keys.find(key => {
      const candidate = users[key];
      return candidate && !String(key).startsWith('dev:')
        && String(candidate.email || '').toLowerCase() === lookupEmail;
    }) || keys.find(key => {
      const candidate = users[key];
      return candidate && String(candidate.email || '').toLowerCase() === lookupEmail;
    }) || '';
  }
  if (!resolvedId && googleSub) {
    resolvedId = keys.find(key => {
      const candidate = users[key];
      return candidate && String(candidate.googleSub || '') === googleSub;
    }) || '';
  }
  if (!resolvedId) resolvedId = userId;
  const existingUser = users[resolvedId];
  const currentPlayerName = existingUser?.playerName || '';
  const customized = existingUser?.playerNameCustomized === true;
  const playerName = (customized || (currentPlayerName && currentPlayerName !== (existingUser?.displayName || '')))
    ? currentPlayerName
    : nickname;
  const updatedUser = normalizeUser({
    id: resolvedId,
    email,
    displayName: existingUser?.displayName || displayName,
    playerName,
    playerNameCustomized: customized,
    avatarUrl: existingUser?.avatarUrl || '',
    bio: existingUser?.bio || '',
    googleSub: existingUser?.googleSub || googleSub,
    picture: existingUser?.picture || picture,
    // Preserva as preferências de cor, notificações e a condição de conta paga
    primaryColor: existingUser?.primaryColor,
    secondaryColor: existingUser?.secondaryColor,
    tertiaryColor: existingUser?.tertiaryColor,
    colorsCustomized: existingUser?.colorsCustomized === true,
    isPaid: existingUser?.isPaid === true || isPaidEmail(email),
    messageNotificationsEnabled: existingUser?.messageNotificationsEnabled !== false,
    // O fallback local guarda as relações junto da conta: um novo login
    // Google não pode apagar a lista de amigos nem os pedidos pendentes.
    friends: existingUser?.friends || [],
    friendRequestsSent: existingUser?.friendRequestsSent || [],
    friendRequestsReceived: existingUser?.friendRequestsReceived || [],
    createdAt: existingUser?.createdAt || now,
    updatedAt: now
  });
  users[resolvedId] = updatedUser;
  if (resolvedId !== userId) {
    console.log(`[banco] conta ${email} encontrada com id ${resolvedId} (id do Google: ${userId}). Mantido o id original.`);
  }
  await writeJsonFile(USERS_FILE, users);
  return updatedUser;
}

async function updateUserProfile(userId, fields) {
  if (useDatabase()) {
    try {
      const p = getPool();
      const updates = [];
      const values = [];
      let idx = 1;
      if (fields.displayName !== undefined) { updates.push(`display_name = $${idx++}`); values.push(fields.displayName); }
      if (fields.playerName !== undefined) { updates.push(`player_name = $${idx++}`); values.push(fields.playerName); }
      if (fields.playerNameCustomized !== undefined) { updates.push(`player_name_customized = $${idx++}`); values.push(fields.playerNameCustomized); }
      if (fields.avatarUrl !== undefined) { updates.push(`avatar_url = $${idx++}`); values.push(fields.avatarUrl); }
      if (fields.bio !== undefined) { updates.push(`bio = $${idx++}`); values.push(fields.bio); }
      if (fields.primaryColor !== undefined) { updates.push(`primary_color = $${idx++}`); values.push(fields.primaryColor); }
      if (fields.secondaryColor !== undefined) { updates.push(`secondary_color = $${idx++}`); values.push(fields.secondaryColor); }
      if (fields.tertiaryColor !== undefined) { updates.push(`tertiary_color = $${idx++}`); values.push(fields.tertiaryColor); }
      if (fields.colorsCustomized !== undefined) { updates.push(`colors_customized = $${idx++}`); values.push(fields.colorsCustomized); }
      if (fields.isPaid !== undefined) { updates.push(`is_paid = $${idx++}`); values.push(fields.isPaid); }
      if (fields.plan !== undefined) { updates.push(`plan = $${idx++}`); values.push(fields.plan); }
      if (fields.messageNotificationsEnabled !== undefined) { updates.push(`message_notifications_enabled = $${idx++}`); values.push(fields.messageNotificationsEnabled); }
      if (fields.paidAt !== undefined) { updates.push(`paid_at = $${idx++}`); values.push(fields.paidAt); }
      updates.push(`updated_at = $${idx++}`); values.push(new Date().toISOString());
      values.push(userId);

      await p.query(`UPDATE users SET ${updates.join(', ')} WHERE id = $${idx}`, values);
      const row = await p.query('SELECT * FROM users WHERE id = $1', [userId]);
      return normalizeUserFromDb(row.rows[0]);
    } catch (error) {
      throw recordDbError(error, "updateUserProfile");
    }
  }

  // Fallback JSON
  const users = await readJsonFile(USERS_FILE);
  const currentUser = users[userId];
  if (!currentUser) return null;
  users[userId] = normalizeUser({ ...currentUser, ...fields, updatedAt: new Date().toISOString() });
  await writeJsonFile(USERS_FILE, users);
  return users[userId];
}

/* ------------------------------------------------------------------
   CONTA PREMIUM
   Ativa o plano premium (pagamento único vitalício) do jogador.
   A operação é idempotente: chamar de novo não causa problema.
------------------------------------------------------------------ */
async function activatePremium(userId, paymentRef) {
  const paidAt = new Date().toISOString();
  const user = await updateUserProfile(userId, {
    isPaid: true,
    plan: PLAN_PREMIUM,
    paidAt
  });
  return { user, paymentRef: paymentRef || '' };
}

/* ------------------------------------------------------------------
   COBRANÇAS PIX
   Cada tentativa de compra gera um registro de pagamento. O registro
   é a fonte de verdade do servidor: o cliente nunca informa que pagou.
------------------------------------------------------------------ */

// Garante que a tabela de cobranças exista (auto-correção em tempo de execução)
let paymentsTableChecked = false;
async function ensurePaymentsTable() {
  if (!useDatabase()) return;
  if (paymentsTableChecked) return;
  const p = getPool();
  if (!p) return;
  try {
    await p.query(`
      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        gateway TEXT DEFAULT 'pix',
        amount NUMERIC DEFAULT 0,
        status TEXT DEFAULT 'pending',
        gateway_ref TEXT DEFAULT '',
        copy_paste TEXT DEFAULT '',
        qr_code TEXT DEFAULT '',
        product_type TEXT DEFAULT 'premium',
        product_id TEXT DEFAULT '',
        product_amount INTEGER NOT NULL DEFAULT 0,
        delivered_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        expires_at TIMESTAMP DEFAULT NOW(),
        paid_at TIMESTAMP
      );
    `);
    // Colunas novas em tabelas já existentes
    await p.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS product_type TEXT DEFAULT 'premium';`);
    await p.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS product_id TEXT DEFAULT '';`);
    await p.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS product_amount INTEGER NOT NULL DEFAULT 0;`);
    await p.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP;`);
    paymentsTableChecked = true;
    dbLastError = null;
  } catch (error) {
    throw recordDbError(error, 'ensurePaymentsTable');
  }
}

function normalizePayment(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id || row.userId,
    gateway: row.gateway || 'pix',
    amount: Number(row.amount || 0),
    status: row.status || 'pending',
    gatewayRef: row.gateway_ref || row.gatewayRef || '',
    copyPaste: row.copy_paste || row.copyPaste || '',
    qrCode: row.qr_code || row.qrCode || '',
    // Produto comprado: 'premium' (conta) ou 'crystals' (pacote da loja)
    productType: row.product_type || row.productType || 'premium',
    productId: row.product_id || row.productId || '',
    productAmount: Math.max(0, Math.floor(Number(row.product_amount ?? row.productAmount) || 0)),
    deliveredAt: row.delivered_at || row.deliveredAt
      ? new Date(row.delivered_at || row.deliveredAt).toISOString()
      : null,
    // Postgres usa snake_case e o fallback JSON usa camelCase
    createdAt: row.created_at || row.createdAt ? new Date(row.created_at || row.createdAt).toISOString() : new Date().toISOString(),
    expiresAt: row.expires_at || row.expiresAt ? new Date(row.expires_at || row.expiresAt).toISOString() : null,
    paidAt: row.paid_at || row.paidAt ? new Date(row.paid_at || row.paidAt).toISOString() : null
  };
}

async function createPayment(payment) {
  const record = {
    id: payment.id,
    userId: payment.userId,
    gateway: payment.gateway || 'pix',
    amount: Number(payment.amount || 0),
    status: payment.status || 'pending',
    gatewayRef: payment.gatewayRef || '',
    copyPaste: payment.copyPaste || '',
    qrCode: payment.qrCode || '',
    productType: payment.productType || 'premium',
    productId: payment.productId || '',
    productAmount: Math.max(0, Math.floor(Number(payment.productAmount) || 0)),
    deliveredAt: payment.deliveredAt || null,
    createdAt: new Date().toISOString(),
    expiresAt: payment.expiresAt || new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    paidAt: null
  };

  if (useDatabase()) {
    try {
      const p = getPool();
      await ensurePaymentsTable();
      await p.query(
        `INSERT INTO payments (id, user_id, gateway, amount, status, gateway_ref, copy_paste, qr_code,
                               product_type, product_id, product_amount, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          record.id, record.userId, record.gateway, record.amount, record.status,
          record.gatewayRef, record.copyPaste, record.qrCode,
          record.productType, record.productId, record.productAmount,
          record.createdAt, record.expiresAt
        ]
      );
      return record;
    } catch (error) {
      throw recordDbError(error, "createPayment");
    }
  }

  const payments = await readJsonFile(PAYMENTS_FILE);
  payments[record.id] = record;
  await writeJsonFile(PAYMENTS_FILE, payments);
  return record;
}

async function getPayment(paymentId) {
  if (!paymentId) return null;
  if (useDatabase()) {
    try {
      const p = getPool();
      await ensurePaymentsTable();
      const result = await p.query('SELECT * FROM payments WHERE id = $1', [paymentId]);
      return result.rows.length ? normalizePayment(result.rows[0]) : null;
    } catch (error) {
      throw recordDbError(error, "getPayment");
    }
  }
  const payments = await readJsonFile(PAYMENTS_FILE);
  return payments[paymentId] ? normalizePayment(payments[paymentId]) : null;
}

async function findPaymentByGatewayRef(gatewayRef) {
  if (!gatewayRef) return null;
  if (useDatabase()) {
    try {
      const p = getPool();
      await ensurePaymentsTable();
      const result = await p.query('SELECT * FROM payments WHERE gateway_ref = $1 ORDER BY created_at DESC LIMIT 1', [gatewayRef]);
      return result.rows.length ? normalizePayment(result.rows[0]) : null;
    } catch (error) {
      throw recordDbError(error, "findPaymentByGatewayRef");
    }
  }
  const payments = await readJsonFile(PAYMENTS_FILE);
  const ids = Object.keys(payments).sort((a, b) => String(payments[b].createdAt).localeCompare(String(payments[a].createdAt)));
  for (const id of ids) {
    if (payments[id].gatewayRef === gatewayRef) return normalizePayment(payments[id]);
  }
  return null;
}

async function updatePayment(paymentId, fields) {
  const current = await getPayment(paymentId);
  if (!current) return null;
  const updated = { ...current, ...fields };

  if (useDatabase()) {
    try {
      const p = getPool();
      await p.query(
        `UPDATE payments SET status = $1, gateway_ref = $2, copy_paste = $3, qr_code = $4, paid_at = $5,
                             product_type = $6, product_id = $7, product_amount = $8, delivered_at = $9
         WHERE id = $10`,
        [
          updated.status,
          updated.gatewayRef,
          updated.copyPaste,
          updated.qrCode,
          updated.paidAt,
          updated.productType || 'premium',
          updated.productId || '',
          Math.max(0, Math.floor(Number(updated.productAmount) || 0)),
          updated.deliveredAt || null,
          paymentId
        ]
      );
      return updated;
    } catch (error) {
      throw recordDbError(error, "updatePayment");
    }
  }

  const payments = await readJsonFile(PAYMENTS_FILE);
  payments[paymentId] = updated;
  await writeJsonFile(PAYMENTS_FILE, payments);
  return updated;
}

async function listPaymentsForUser(userId) {
  if (!userId) return [];
  if (useDatabase()) {
    try {
      const p = getPool();
      await ensurePaymentsTable();
      const result = await p.query('SELECT * FROM payments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20', [userId]);
      return result.rows.map(normalizePayment);
    } catch (error) {
      throw recordDbError(error, "listPaymentsForUser");
    }
  }
  const payments = await readJsonFile(PAYMENTS_FILE);
  return Object.values(payments)
    .filter(payment => payment.userId === userId)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 20)
    .map(normalizePayment);
}

/* ------------------------------------------------------------------
   NICKNAME
   O nome exibido no site é sempre o apelido (prefixo do e-mail).
   Contas antigas ainda podem ter o nome completo no campo player_name:
   nesse caso o apelido é ajustado uma única vez.
------------------------------------------------------------------ */
async function ensureNickname(user) {
  if (!user) return null;
  // Nickname escolhido pelo jogador (contas Premium): nunca é alterado
  if (user.playerNameCustomized) return user;
  const nickname = String(user.playerName || '').trim();
  const displayName = String(user.displayName || '').trim();
  const emailPrefix = String(user.email || '').split('@')[0];

  // Só troca quando o apelido ainda é o nome completo gerado automaticamente
  if (nickname && nickname !== displayName) return user;
  if (!emailPrefix || nickname === emailPrefix) return user;

  try {
    return await updateUserProfile(user.id, { playerName: emailPrefix });
  } catch (error) {
    return { ...user, playerName: emailPrefix };
  }
}

/* ------------------------------------------------------------------
   Sessões
------------------------------------------------------------------ */
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + 1000 * 60 * 60 * 24 * 7;

  if (useDatabase()) {
    try {
      const p = getPool();
      await p.query('INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)', [token, userId, expiresAt]);
    } catch (error) {
      throw recordDbError(error, "createSession");
    }
  } else {
    // updateJsonFile serializa leitura+escrita na mesma fila: com dois
    // logins simultâneos, o par read+write separado perdia a 1ª sessão
    await updateJsonFile(SESSIONS_FILE, (sessions) => {
      sessions[token] = { userId, expiresAt };
      return sessions;
    });
  }
  return token;
}

async function getSessionUser(token) {
  if (!token) return null;

  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query('SELECT * FROM sessions WHERE token = $1', [token]);
      if (result.rows.length === 0) return null;
      const session = result.rows[0];
      // expires_at é BIGINT: o driver pg devolve int8 como string, então
      // typeof === 'number' nunca era verdadeiro e a sessão nunca expirava
      // (token vazado valeria para sempre). Normalizar antes de comparar.
      const expiresAt = Number(session.expires_at);
      if (Number.isFinite(expiresAt) && expiresAt < Date.now()) {
        await p.query('DELETE FROM sessions WHERE token = $1', [token]);
        return null;
      }
      return ensureNickname(await getUserById(session.user_id));
    } catch (error) {
      throw recordDbError(error, "getSessionUser");
    }
  } else {
    let sessionUserId = null;
    await updateJsonFile(SESSIONS_FILE, (sessions) => {
      const session = sessions[token];
      if (!session) return sessions;
      if (typeof session.expiresAt === 'number' && session.expiresAt < Date.now()) {
        delete sessions[token];
        return sessions;
      }
      sessionUserId = session.userId;
      return sessions;
    });
    return sessionUserId !== null ? ensureNickname(await getUserById(sessionUserId)) : null;
  }
}

async function destroySession(token) {
  if (!token) return;
  if (useDatabase()) {
    try {
      const p = getPool();
      await p.query('DELETE FROM sessions WHERE token = $1', [token]);
    } catch (error) {
      throw recordDbError(error, "destroySession");
    }
  } else {
    await updateJsonFile(SESSIONS_FILE, (sessions) => {
      if (sessions[token]) delete sessions[token];
      return sessions;
    });
  }
}

// Remove sessões expiradas (ou inválidas) do banco local/PostgreSQL.
// Evita que validações locais deixem lixo em data/sessions.json e libera
// o diagnóstico para mostrar quantas sessões foram limpas automaticamente.
async function pruneExpiredSessions() {
  const now = Date.now();
  let removed = 0;

  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query('DELETE FROM sessions WHERE expires_at < $1', [now]);
      removed = Number(result.rowCount) || 0;
    } catch (error) {
      recordDbError(error, 'pruneExpiredSessions');
      return 0;
    }
  } else {
    await updateJsonFile(SESSIONS_FILE, (sessions) => {
      const data = sessions && typeof sessions === 'object' && !Array.isArray(sessions) ? sessions : {};
      for (const token of Object.keys(data)) {
        const session = data[token];
        const expiresAt = Number(session && session.expiresAt);
        if (!session || !Number.isFinite(expiresAt) || expiresAt <= now) {
          delete data[token];
          removed += 1;
        }
      }
      return data;
    });
  }

  sessionsPrunedTotal += removed;
  sessionsPrunedLast = new Date().toISOString();
  return removed;
}

/* ------------------------------------------------------------------
   Partidas
------------------------------------------------------------------ */
const MATCH_MAX_AGE_DAYS = 180;

// Partidas contra a CPU (SINGLE PLAYER) não fazem parte do histórico
function isCpuMatchRecord(record) {
  if (!record) return true;
  const mode = String(record.mode || '').trim().toLowerCase();
  const opponent = String(record.opponentName || '').trim().toLowerCase();
  return mode === 'local' || opponent === 'cpu';
}

// O histórico é gravado como OBJETO { userId: [partidas] }. Uma semente
// legada em formato de array ([] ) fazia matches[userId] virar uma
// propriedade invisível no JSON.stringify — a partida era "gravada" e
// sumia (histórico sempre vazio). Normaliza qualquer forma inválida.
function asMatchStore(value) {
  return (value && typeof value === 'object' && !Array.isArray(value)) ? value : {};
}

function isFreshMatchRecord(record, cutoff) {
  const when = new Date(record && record.finishedAt).getTime();
  return !Number.isFinite(when) || when >= cutoff;
}

async function createMatchRecord(userId, record) {
  if (isCpuMatchRecord(record)) return;

  if (useDatabase()) {
    try {
      const p = getPool();
      await p.query(
        `INSERT INTO matches (id, user_id, mode, result, player_score, opponent_score, opponent_name, match_seconds, finished_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [record.id, userId, record.mode, record.result, record.playerScore, record.opponentScore, record.opponentName, Number(record.matchSeconds) || null, record.finishedAt]
      );
      // Limpa partidas contra a CPU, registros antigos e o excedente do limite
      await p.query(
        `DELETE FROM matches
         WHERE user_id = $1
           AND (mode = 'local'
                OR LOWER(TRIM(opponent_name)) = 'cpu'
                OR finished_at < NOW() - INTERVAL '180 days')`,
        [userId]
      );
      await p.query(
        `DELETE FROM matches WHERE user_id = $1 AND id NOT IN (SELECT id FROM matches WHERE user_id = $1 ORDER BY finished_at DESC LIMIT 100)`,
        [userId]
      );
      return;
    } catch (error) {
      throw recordDbError(error, "createMatchRecord");
    }
  }

  // SQLite embutido: usa a tabela 'matches' do schema (criada em ensureDatabaseSchema)
  if (sqliteDb) {
    try {
      const stmt = sqliteDb.prepare(
        `INSERT INTO matches (id, user_id, mode, result, player_score, opponent_score, opponent_name, match_seconds, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      stmt.run(record.id, userId, record.mode, record.result, record.playerScore, record.opponentScore, record.opponentName, Number(record.matchSeconds) || null, record.finishedAt);
      // Limpa partidas contra a CPU, registros antigos e o excedente do limite
      sqliteDb.prepare(
        `DELETE FROM matches
         WHERE user_id = ?
           AND (mode = 'local'
                OR LOWER(TRIM(opponent_name)) = 'cpu'
                OR finished_at < datetime('now', '-180 days'))`
      ).run(userId);
      sqliteDb.prepare(
        `DELETE FROM matches WHERE user_id = ? AND id NOT IN (SELECT id FROM matches WHERE user_id = ? ORDER BY finished_at DESC LIMIT 100)`
      ).run(userId, userId);
      return;
    } catch (error) {
      throw recordDbError(error, "createMatchRecord");
    }
  }

  // Leitura+escrita na mesma fila: partidas gravadas em paralelo não se
  // sobrescrevem (o par read+write separado perdia o registro do outro)
  await updateJsonFile(MATCHES_FILE, (raw) => {
    const matches = asMatchStore(raw);
    const cutoff = Date.now() - MATCH_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    const history = (Array.isArray(matches[userId]) ? matches[userId] : [])
      .filter(item => !isCpuMatchRecord(item) && isFreshMatchRecord(item, cutoff));
    history.unshift(record);
    matches[userId] = history.slice(0, 100);
    return matches;
  });
}

async function listMatchRecords(userId) {
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `SELECT id, finished_at AS "finishedAt", mode, result, player_score AS "playerScore", opponent_score AS "opponentScore", opponent_name AS "opponentName", match_seconds AS "matchSeconds"
         FROM matches
         WHERE user_id = $1
           AND mode <> 'local'
           AND LOWER(TRIM(opponent_name)) <> 'cpu'
           AND finished_at >= NOW() - INTERVAL '180 days'
         ORDER BY finished_at DESC
         LIMIT 50`,
        [userId]
      );
      return { matches: result.rows };
    } catch (error) {
      throw recordDbError(error, "listMatchRecords");
    }
  }

  // SQLite embutido
  if (sqliteDb) {
    try {
      const rows = sqliteDb.prepare(
        `SELECT id, finished_at AS "finishedAt", mode, result, player_score AS "playerScore", opponent_score AS "opponentScore", opponent_name AS "opponentName", match_seconds AS "matchSeconds"
         FROM matches
         WHERE user_id = ?
           AND mode <> 'local'
           AND LOWER(TRIM(opponent_name)) <> 'cpu'
           AND finished_at >= datetime('now', '-180 days')
         ORDER BY finished_at DESC
         LIMIT 50`
      ).all(userId);
      return { matches: rows };
    } catch (error) {
      throw recordDbError(error, "listMatchRecords");
    }
  }

  const matches = asMatchStore(await readJsonFile(MATCHES_FILE));
  const cutoff = Date.now() - MATCH_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  const history = (Array.isArray(matches[userId]) ? matches[userId] : [])
    .filter(item => !isCpuMatchRecord(item) && isFreshMatchRecord(item, cutoff));
  return { matches: history.slice(0, 50) };
}

async function listMatchRecordsForUser(targetUserId) {
  return listMatchRecords(targetUserId);
}

/* -------------------------------------------------------------
   TAXA DE VITÓRIA DO PERFIL
   Partidas multiplayer (online) vencidas ÷ partidas jogadas.

   A Liga é a FONTE DA VERDADE para suas próprias partidas:
   saveLeagueStanding grava wins/losses acumulados (históricos +
   novos), então usamos esses totais em vez das linhas de 'matches'
   com mode='liga' — que passariam a contar em dobro quando a
   partida é gravada no histórico. Por isso o filtro exclui 'liga'.

   Não há corte de data: a taxa vale para toda a história da conta.
------------------------------------------------------------- */
async function getMatchWinRate(userId) {
  if (useDatabase()) {
    try {
      const p = getPool();
      // Partidas da tabela matches, EXCETO Liga (contada via league_standings)
      const matchResult = await p.query(
        `SELECT COUNT(*)::int AS played,
                COUNT(*) FILTER (WHERE result = 'win')::int AS wins
         FROM matches
         WHERE user_id = $1
           AND mode NOT IN ('local', 'liga')
           AND LOWER(TRIM(COALESCE(opponent_name, ''))) <> 'cpu'`,
        [userId]
      );
      // Vitórias/derrotas da Liga (tabela league_standings)
      const leagueResult = await p.query(
        `SELECT wins::int AS lwins, losses::int AS llosses
         FROM league_standings
         WHERE user_id = $1`,
        [userId]
      );
      const mrow = (matchResult.rows && matchResult.rows[0]) || {};
      const lrow = (leagueResult.rows && leagueResult.rows[0]) || {};
      const matchWins = Number(mrow.wins) || 0;
      const matchPlayed = Number(mrow.played) || 0;
      const leagueWins = Number(lrow.lwins) || 0;
      const leagueLosses = Number(lrow.llosses) || 0;
      return {
        wins: matchWins + leagueWins,
        played: matchPlayed + leagueWins + leagueLosses
      };
    } catch (error) {
      throw recordDbError(error, "getMatchWinRate");
    }
  }

  // SQLite: as partidas vêm da tabela 'matches', mas a Liga vem do
  // LEAGUE_FILE — é onde saveLeagueStanding grava de fato (a tabela
  // league_standings só é semeada no boot e ficaria desatualizada).
  if (sqliteDb) {
    try {
      const mrow = sqliteDb.prepare(
        `SELECT COUNT(*) AS played,
                SUM(CASE WHEN result = 'win' THEN 1 ELSE 0 END) AS wins
         FROM matches
         WHERE user_id = ?
           AND mode NOT IN ('local', 'liga')
           AND LOWER(TRIM(COALESCE(opponent_name, ''))) <> 'cpu'`
      ).get(userId);
      const matchWins = Number(mrow?.wins) || 0;
      const matchPlayed = Number(mrow?.played) || 0;

      const leagueData = await readJsonFile(LEAGUE_FILE);
      const league = (leagueData && leagueData[userId]) || {};
      const leagueWins = Number(league.wins) || 0;
      const leagueLosses = Number(league.losses) || 0;

      return {
        wins: matchWins + leagueWins,
        played: matchPlayed + leagueWins + leagueLosses
      };
    } catch (error) {
      throw recordDbError(error, "getMatchWinRate");
    }
  }

  // Fallback JSON: matches.json + league.json
  const matches = asMatchStore(await readJsonFile(MATCHES_FILE));
  const history = (Array.isArray(matches[userId]) ? matches[userId] : [])
    .filter(item => !isCpuMatchRecord(item) && String(item && item.mode || '') !== 'liga');
  const matchWins = history.filter(item => item && item.result === 'win').length;
  const matchPlayed = history.length;

  const leagueData = await readJsonFile(LEAGUE_FILE);
  const league = (leagueData && leagueData[userId]) || {};
  const leagueWins = Number(league.wins) || 0;
  const leagueLosses = Number(league.losses) || 0;

  return {
    wins: matchWins + leagueWins,
    played: matchPlayed + leagueWins + leagueLosses
  };
}

/* ------------------------------------------------------------------
   PROVA SOCIAL (roadmap #25)
   Contadores públicos do jogo: quantas partidas já foram jogadas e
   quantas contas existem. Servem à tela inicial (landing).
------------------------------------------------------------------ */
async function countMatchRecords() {
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `SELECT COUNT(*)::int AS total
         FROM matches
         WHERE mode <> 'local'
           AND LOWER(TRIM(opponent_name)) <> 'cpu'`
      );
      return Number(result.rows[0] && result.rows[0].total) || 0;
    } catch (error) {
      throw recordDbError(error, "countMatchRecords");
    }
  }

  // SQLite embutido
  if (sqliteDb) {
    try {
      const row = sqliteDb.prepare(
        `SELECT COUNT(*) AS total
         FROM matches
         WHERE mode <> 'local'
           AND LOWER(TRIM(opponent_name)) <> 'cpu'`
      ).get();
      return Number(row?.total) || 0;
    } catch (error) {
      throw recordDbError(error, "countMatchRecords");
    }
  }

  const matches = asMatchStore(await readJsonFile(MATCHES_FILE));
  let total = 0;
  for (const userId of Object.keys(matches)) {
    const history = Array.isArray(matches[userId]) ? matches[userId] : [];
    for (const record of history) {
      if (!isCpuMatchRecord(record)) total += 1;
    }
  }
  return total;
}

// Total de contas criadas (visitantes com conta Google)
async function countRegisteredPlayers() {
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query('SELECT COUNT(*)::int AS total FROM users');
      return Number(result.rows[0] && result.rows[0].total) || 0;
    } catch (error) {
      throw recordDbError(error, "countRegisteredPlayers");
    }
  }

  const users = await readJsonFile(USERS_FILE);
  return Object.keys(users || {}).length;
}

/* ------------------------------------------------------------------
   Limpeza do histórico de partidas de um usuário específico
   Usado quando o próprio usuário (Premium) quer apagar seu histórico.
------------------------------------------------------------------ */
async function clearMatchRecordsForUser(userId) {
  if (!userId) return { cleared: false, error: 'userId não informado' };

  if (useDatabase()) {
    try {
      const p = getPool();
      await p.query('DELETE FROM matches WHERE user_id = $1', [userId]);
      return { cleared: true };
    } catch (error) {
      throw recordDbError(error, "clearMatchRecordsForUser");
    }
  }

  // Fallback JSON: remove as partidas do usuário específico
  const matches = asMatchStore(await readJsonFile(MATCHES_FILE));
  if (matches[userId]) {
    delete matches[userId];
    await writeJsonFile(MATCHES_FILE, matches);
  }
  return { cleared: true };
}

/* ------------------------------------------------------------------
   Limpeza completa do histórico de partidas (todos os usuários)
   Mantida para uso administrativo futuro, se necessário.
------------------------------------------------------------------ */
async function clearAllMatchRecords() {
  if (useDatabase()) {
    try {
      const p = getPool();
      await p.query('DELETE FROM matches');
      return { cleared: true };
    } catch (error) {
      throw recordDbError(error, "clearAllMatchRecords");
    }
  }

  // Fallback JSON: zera o arquivo de partidas
  await writeJsonFile(MATCHES_FILE, {});
  return { cleared: true };
}

/* ------------------------------------------------------------------
   Classificação da Liga (tiers e pontos)
   ------------------------------------------------------------------ */
function normalizeLeagueStanding(row) {
  if (!row) return null;
  return {
    userId: row.user_id || row.userId,
    tier: row.tier || 'F',
    points: Number(row.points) || 0,
    wins: Number(row.wins) || 0,
    losses: Number(row.losses) || 0,
    seriesWins: Number(row.series_wins !== undefined ? row.series_wins : row.seriesWins) || 0,
    seriesLosses: Number(row.series_losses !== undefined ? row.series_losses : row.seriesLosses) || 0,
    promotionPending: row.promotion_pending === true || row.promotionPending === true,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString()
  };
}

// Classificação do jogador (null quando ele ainda não jogou a Liga)
async function getLeagueStanding(userId) {
  if (!userId) return null;
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `SELECT user_id, tier, points, wins, losses, series_wins, series_losses, promotion_pending, updated_at
         FROM league_standings WHERE user_id = $1`,
        [userId]
      );
      return result.rows.length ? normalizeLeagueStanding(result.rows[0]) : null;
    } catch (error) {
      throw recordDbError(error, "getLeagueStanding");
    }
  }
  const league = await readJsonFile(LEAGUE_FILE);
  return normalizeLeagueStanding(league[userId]);
}

// Cria a classificação do jogador no tier F (todos começam do zero)
async function ensureLeagueStanding(userId) {
  if (!userId) return null;
  const existing = await getLeagueStanding(userId);
  if (existing) return existing;

  const fresh = {
    userId,
    tier: 'F',
    points: 0,
    wins: 0,
    losses: 0,
    seriesWins: 0,
    seriesLosses: 0,
    promotionPending: false,
    updatedAt: new Date().toISOString()
  };

  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `INSERT INTO league_standings (user_id, tier, points, wins, losses, series_wins, series_losses, promotion_pending, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (user_id) DO UPDATE SET updated_at = NOW()
         RETURNING user_id, tier, points, wins, losses, series_wins, series_losses, promotion_pending, updated_at`,
        [fresh.userId, fresh.tier, fresh.points, fresh.wins, fresh.losses, fresh.seriesWins, fresh.seriesLosses, fresh.promotionPending]
      );
      return result.rows.length ? normalizeLeagueStanding(result.rows[0]) : fresh;
    } catch (error) {
      throw recordDbError(error, "ensureLeagueStanding");
    }
  }

  await updateJsonFile(LEAGUE_FILE, (league) => {
    league[fresh.userId] = fresh;
    return league;
  });
  return fresh;
}

// Grava a classificação atualizada do jogador
async function saveLeagueStanding(userId, standing) {
  if (!userId || !standing) return null;
  const row = {
    userId,
    tier: standing.tier || 'F',
    points: Number(standing.points) || 0,
    wins: Number(standing.wins) || 0,
    losses: Number(standing.losses) || 0,
    seriesWins: Number(standing.seriesWins) || 0,
    seriesLosses: Number(standing.seriesLosses) || 0,
    promotionPending: Boolean(standing.promotionPending),
    updatedAt: new Date().toISOString()
  };

  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `INSERT INTO league_standings (user_id, tier, points, wins, losses, series_wins, series_losses, promotion_pending, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (user_id) DO UPDATE SET
           tier = EXCLUDED.tier,
           points = EXCLUDED.points,
           wins = EXCLUDED.wins,
           losses = EXCLUDED.losses,
           series_wins = EXCLUDED.series_wins,
           series_losses = EXCLUDED.series_losses,
           promotion_pending = EXCLUDED.promotion_pending,
           updated_at = NOW()
         RETURNING user_id, tier, points, wins, losses, series_wins, series_losses, promotion_pending, updated_at`,
        [row.userId, row.tier, row.points, row.wins, row.losses, row.seriesWins, row.seriesLosses, row.promotionPending]
      );
      return result.rows.length ? normalizeLeagueStanding(result.rows[0]) : row;
    } catch (error) {
      throw recordDbError(error, "saveLeagueStanding");
    }
  }

  await updateJsonFile(LEAGUE_FILE, (league) => {
    league[row.userId] = row;
    return league;
  });
  return row;
}

// Lista a classificação de um tier (usada no ranking do tier S)
async function listLeagueStandingsByTier(tier) {
  const wanted = String(tier || 'F').toUpperCase();
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `SELECT user_id, tier, points, wins, losses, series_wins, series_losses, promotion_pending, updated_at
         FROM league_standings WHERE UPPER(tier) = $1
         ORDER BY points DESC, updated_at ASC`,
        [wanted]
      );
      return result.rows.map(normalizeLeagueStanding);
    } catch (error) {
      throw recordDbError(error, "listLeagueStandingsByTier");
    }
  }
  const league = await readJsonFile(LEAGUE_FILE);
  return Object.keys(league)
    .map(key => normalizeLeagueStanding(league[key]))
    .filter(row => row && String(row.tier).toUpperCase() === wanted)
    .sort((a, b) => (b.points - a.points) || String(a.updatedAt).localeCompare(String(b.updatedAt)));
}

// Posição do jogador dentro do tier (1 = melhor pontuação)
async function getLeagueTierRank(userId, tier) {
  const list = await listLeagueStandingsByTier(tier);
  const index = list.findIndex(row => row.userId === userId);
  return index === -1 ? null : index + 1;
}

/* ------------------------------------------------------------------
   Amizades
------------------------------------------------------------------ */
async function getFriends(userId) {
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `SELECT u.id, u.email, u.display_name AS "displayName", u.player_name AS "playerName", u.player_name_customized, u.picture, u.avatar_url AS "avatarUrl", u.plan, u.is_paid, u.paid_at
         FROM friends f 
         JOIN users u ON u.id = f.friend_id 
         WHERE f.user_id = $1 
         ORDER BY 
           split_part(u.player_name, ' ', 1) ASC,
           split_part(u.player_name, ' ', 2) ASC,
           u.email ASC`,
        [userId]
      );
      return result.rows.map(normalizeUserFromDb);
    } catch (error) {
      throw recordDbError(error, "getFriends");
    }
  }

  const users = await readJsonFile(USERS_FILE);
  const current = users[userId];
  if (!current) return [];
  current.friends = Array.isArray(current.friends) ? current.friends : [];
  return current.friends
    .map(id => users[id] ? normalizeUser(users[id]) : null)
    .filter(Boolean)
    .sort((a, b) => {
      const getFirstName = (name) => (name || '').split(' ')[0] || '';
      const getLastName = (name) => (name || '').split(' ').slice(1).join(' ') || '';
      const firstA = getFirstName(a.playerName || a.displayName);
      const firstB = getFirstName(b.playerName || b.displayName);
      if (firstA !== firstB) return firstA.localeCompare(firstB);
      const lastA = getLastName(a.playerName || a.displayName);
      const lastB = getLastName(b.playerName || b.displayName);
      if (lastA !== lastB) return lastA.localeCompare(lastB);
      return (a.email || '').localeCompare(b.email || '');
    });
}

async function getSentRequests(userId) {
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `SELECT u.id, u.email, u.display_name AS "displayName", u.player_name AS "playerName", u.picture, u.avatar_url AS "avatarUrl"
         FROM friend_requests fr
         JOIN users u ON u.id = fr.to_user_id
         WHERE fr.from_user_id = $1 AND fr.status = 'pending'`,
        [userId]
      );
      return result.rows.map(normalizeUserFromDb);
    } catch (error) {
      throw recordDbError(error, "getSentRequests");
    }
  }

  const users = await readJsonFile(USERS_FILE);
  const current = users[userId];
  if (!current) return [];
  current.friendRequestsSent = Array.isArray(current.friendRequestsSent) ? current.friendRequestsSent : [];
  return current.friendRequestsSent
    .map(id => users[id] ? normalizeUser(users[id]) : null)
    .filter(Boolean);
}

async function getReceivedRequests(userId) {
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `SELECT u.id, u.email, u.display_name AS "displayName", u.player_name AS "playerName", u.picture, u.avatar_url AS "avatarUrl"
         FROM friend_requests fr
         JOIN users u ON u.id = fr.from_user_id
         WHERE fr.to_user_id = $1 AND fr.status = 'pending'`,
        [userId]
      );
      return result.rows.map(normalizeUserFromDb);
    } catch (error) {
      throw recordDbError(error, "getReceivedRequests");
    }
  }

  const users = await readJsonFile(USERS_FILE);
  const current = users[userId];
  if (!current) return [];
  current.friendRequestsReceived = Array.isArray(current.friendRequestsReceived) ? current.friendRequestsReceived : [];
  return current.friendRequestsReceived
    .map(id => users[id] ? normalizeUser(users[id]) : null)
    .filter(Boolean);
}

async function getRelation(currentUserId, targetUserId) {
  if (currentUserId === targetUserId) return 'self';
  if (useDatabase()) {
    try {
      const p = getPool();
      const friendRes = await p.query('SELECT 1 FROM friends WHERE user_id = $1 AND friend_id = $2', [currentUserId, targetUserId]);
      if (friendRes.rows.length > 0) return 'friend';
      const sentRes = await p.query('SELECT 1 FROM friend_requests WHERE from_user_id = $1 AND to_user_id = $2 AND status = $3', [currentUserId, targetUserId, 'pending']);
      if (sentRes.rows.length > 0) return 'sent';
      const receivedRes = await p.query('SELECT 1 FROM friend_requests WHERE from_user_id = $1 AND to_user_id = $2 AND status = $3', [targetUserId, currentUserId, 'pending']);
      if (receivedRes.rows.length > 0) return 'received';
      return 'none';
    } catch (error) {
      throw recordDbError(error, "getRelation");
    }
  }

  const users = await readJsonFile(USERS_FILE);
  const current = users[currentUserId];
  if (!current) return 'none';
  current.friends = Array.isArray(current.friends) ? current.friends : [];
  current.friendRequestsSent = Array.isArray(current.friendRequestsSent) ? current.friendRequestsSent : [];
  current.friendRequestsReceived = Array.isArray(current.friendRequestsReceived) ? current.friendRequestsReceived : [];
  if (current.friends.includes(targetUserId)) return 'friend';
  if (current.friendRequestsSent.includes(targetUserId)) return 'sent';
  if (current.friendRequestsReceived.includes(targetUserId)) return 'received';
  return 'none';
}

async function sendFriendRequest(fromUserId, toUserId) {
  if (fromUserId === toUserId) throw new Error('Você não pode adicionar a si mesmo.');

  if (useDatabase()) {
    try {
      const p = getPool();
      const rel = await getRelation(fromUserId, toUserId);
      if (rel === 'friend') throw new Error('Esta conta já é seu amigo.');
      if (rel === 'sent') throw new Error('Solicitação de amizade já enviada para esta conta.');
      if (rel === 'received') throw new Error('Esta conta já lhe enviou uma solicitação de amizade.');

      await p.query(
        `INSERT INTO friend_requests (from_user_id, to_user_id, status) VALUES ($1, $2, 'pending')`,
        [fromUserId, toUserId]
      );
    } catch (error) {
      if (error.message.includes('já') || error.message.includes('não encontrada')) throw error;
      throw recordDbError(error, "sendFriendRequest");
    }
  } else {
    // Leitura+escrita na fila (updateJsonFile): pedidos simultâneos não
    // se sobrescrevem. Erros de negócio lançados dentro do updater abortam
    // antes da gravação — nada é persistido pela metade.
    await updateJsonFile(USERS_FILE, (users) => {
      const current = users[fromUserId];
      const target = users[toUserId];
      if (!current || !target) throw new Error('Conta não encontrada.');

      current.friends = Array.isArray(current.friends) ? current.friends : [];
      current.friendRequestsSent = Array.isArray(current.friendRequestsSent) ? current.friendRequestsSent : [];
      current.friendRequestsReceived = Array.isArray(current.friendRequestsReceived) ? current.friendRequestsReceived : [];
      target.friendRequestsReceived = Array.isArray(target.friendRequestsReceived) ? target.friendRequestsReceived : [];
      target.friendRequestsSent = Array.isArray(target.friendRequestsSent) ? target.friendRequestsSent : [];

      if (current.friends.includes(toUserId)) throw new Error('Esta conta já é seu amigo.');
      if (current.friendRequestsSent.includes(toUserId)) throw new Error('Solicitação de amizade já enviada para esta conta.');
      if (current.friendRequestsReceived.includes(toUserId)) throw new Error('Esta conta já lhe enviou uma solicitação de amizade.');

      current.friendRequestsSent.push(toUserId);
      target.friendRequestsReceived.push(fromUserId);
      current.updatedAt = new Date().toISOString();
      target.updatedAt = new Date().toISOString();
      return users;
    });
  }
}

async function acceptFriendRequest(toUserId, fromUserId) {
  if (useDatabase()) {
    try {
      const p = getPool();
      const res = await p.query('SELECT 1 FROM friend_requests WHERE from_user_id = $1 AND to_user_id = $2 AND status = $3', [fromUserId, toUserId, 'pending']);
      if (res.rows.length === 0) throw new Error('Solicitação de amizade não encontrada.');

      await p.query('UPDATE friend_requests SET status = $1 WHERE from_user_id = $2 AND to_user_id = $3 AND status = $4', ['accepted', fromUserId, toUserId, 'pending']);
      await p.query('INSERT INTO friends (user_id, friend_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [toUserId, fromUserId]);
      await p.query('INSERT INTO friends (user_id, friend_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [fromUserId, toUserId]);
    } catch (error) {
      if (error.message === 'Solicitação de amizade não encontrada.') throw error;
      throw recordDbError(error, "acceptFriendRequest");
    }
  } else {
    // Leitura+escrita na fila (updateJsonFile): aceites simultâneos não
    // se sobrescrevem
    await updateJsonFile(USERS_FILE, (users) => {
      const current = users[toUserId];
      const target = users[fromUserId];
      if (!current || !target) throw new Error('Conta não encontrada.');

      current.friendRequestsReceived = Array.isArray(current.friendRequestsReceived) ? current.friendRequestsReceived : [];
      current.friends = Array.isArray(current.friends) ? current.friends : [];
      target.friendRequestsSent = Array.isArray(target.friendRequestsSent) ? target.friendRequestsSent : [];
      target.friends = Array.isArray(target.friends) ? target.friends : [];

      if (!current.friendRequestsReceived.includes(fromUserId) || !target.friendRequestsSent.includes(toUserId)) {
        throw new Error('Solicitação de amizade não encontrada.');
      }

      current.friendRequestsReceived = current.friendRequestsReceived.filter(id => id !== fromUserId);
      target.friendRequestsSent = target.friendRequestsSent.filter(id => id !== toUserId);
      if (!current.friends.includes(fromUserId)) current.friends.push(fromUserId);
      if (!target.friends.includes(toUserId)) target.friends.push(toUserId);
      current.updatedAt = new Date().toISOString();
      target.updatedAt = new Date().toISOString();
      return users;
    });
  }
}

async function declineFriendRequest(toUserId, fromUserId) {
  if (useDatabase()) {
    try {
      const p = getPool();
      const res = await p.query('SELECT 1 FROM friend_requests WHERE from_user_id = $1 AND to_user_id = $2 AND status = $3', [fromUserId, toUserId, 'pending']);
      if (res.rows.length === 0) throw new Error('Solicitação de amizade não encontrada.');
      await p.query('UPDATE friend_requests SET status = $1 WHERE from_user_id = $2 AND to_user_id = $3 AND status = $4', ['declined', fromUserId, toUserId, 'pending']);
    } catch (error) {
      if (error.message === 'Solicitação de amizade não encontrada.') throw error;
      throw recordDbError(error, "declineFriendRequest");
    }
  } else {
    const users = await readJsonFile(USERS_FILE);
    const current = users[toUserId];
    const target = users[fromUserId];
    if (!current || !target) throw new Error('Conta não encontrada.');

    current.friendRequestsReceived = Array.isArray(current.friendRequestsReceived) ? current.friendRequestsReceived : [];
    target.friendRequestsSent = Array.isArray(target.friendRequestsSent) ? target.friendRequestsSent : [];

    if (!current.friendRequestsReceived.includes(fromUserId)) throw new Error('Solicitação de amizade não encontrada.');
    current.friendRequestsReceived = current.friendRequestsReceived.filter(id => id !== fromUserId);
    target.friendRequestsSent = target.friendRequestsSent.filter(id => id !== toUserId);
    current.updatedAt = new Date().toISOString();
    target.updatedAt = new Date().toISOString();
    await writeJsonFile(USERS_FILE, users);
  }
}

async function cancelFriendRequest(fromUserId, toUserId) {
  if (useDatabase()) {
    try {
      const p = getPool();
      const res = await p.query('SELECT 1 FROM friend_requests WHERE from_user_id = $1 AND to_user_id = $2 AND status = $3', [fromUserId, toUserId, 'pending']);
      if (res.rows.length === 0) throw new Error('Solicitação de amizade não encontrada.');
      await p.query('UPDATE friend_requests SET status = $1 WHERE from_user_id = $2 AND to_user_id = $3 AND status = $4', ['cancelled', fromUserId, toUserId, 'pending']);
    } catch (error) {
      if (error.message === 'Solicitação de amizade não encontrada.') throw error;
      throw recordDbError(error, "cancelFriendRequest");
    }
  } else {
    const users = await readJsonFile(USERS_FILE);
    const current = users[fromUserId];
    const target = users[toUserId];
    if (!current || !target) throw new Error('Conta não encontrada.');

    current.friendRequestsSent = Array.isArray(current.friendRequestsSent) ? current.friendRequestsSent : [];
    target.friendRequestsReceived = Array.isArray(target.friendRequestsReceived) ? target.friendRequestsReceived : [];

    if (!current.friendRequestsSent.includes(toUserId)) throw new Error('Solicitação de amizade não encontrada.');
    current.friendRequestsSent = current.friendRequestsSent.filter(id => id !== toUserId);
    target.friendRequestsReceived = target.friendRequestsReceived.filter(id => id !== fromUserId);
    current.updatedAt = new Date().toISOString();
    target.updatedAt = new Date().toISOString();
    await writeJsonFile(USERS_FILE, users);
  }
}

async function removeFriend(userId, friendId) {
  if (useDatabase()) {
    try {
      const p = getPool();
      const res = await p.query('SELECT 1 FROM friends WHERE user_id = $1 AND friend_id = $2', [userId, friendId]);
      if (res.rows.length === 0) throw new Error('Esta conta não está na sua lista de amigos.');
      await p.query('DELETE FROM friends WHERE user_id = $1 AND friend_id = $2', [userId, friendId]);
      await p.query('DELETE FROM friends WHERE user_id = $1 AND friend_id = $2', [friendId, userId]);
    } catch (error) {
      if (error.message === 'Esta conta não está na sua lista de amigos.') throw error;
      throw recordDbError(error, "removeFriend");
    }
  } else {
    const users = await readJsonFile(USERS_FILE);
    const current = users[userId];
    const target = users[friendId];
    if (!current || !target) throw new Error('Conta não encontrada.');

    current.friends = Array.isArray(current.friends) ? current.friends : [];
    target.friends = Array.isArray(target.friends) ? target.friends : [];

    if (!current.friends.includes(friendId)) throw new Error('Esta conta não está na sua lista de amigos.');
    current.friends = current.friends.filter(id => id !== friendId);
    target.friends = target.friends.filter(id => id !== userId);
    current.updatedAt = new Date().toISOString();
    target.updatedAt = new Date().toISOString();
    await writeJsonFile(USERS_FILE, users);
  }
}

/* ------------------------------------------------------------------
   MENSAGENS PRIVADAS ENTRE AMIGOS
   O texto pertence ao usuário e é persistido exatamente como foi
   enviado. O fallback local usa data/messages.json; no Postgres usa
   a tabela private_messages.
------------------------------------------------------------------ */
const PRIVATE_MESSAGE_MAX_LENGTH = 1000;
const PRIVATE_MESSAGE_LIST_LIMIT = 200;

function privateMessageBusinessError(message, code) {
  const error = new Error(message);
  error.code = code || 'PRIVATE_MESSAGE_BUSINESS_ERROR';
  error.privateMessageBusiness = true;
  return error;
}

function privateMessageIso(value, fallback) {
  if (!value) return fallback || new Date().toISOString();
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return fallback || new Date().toISOString();
  return date.toISOString();
}

function normalizePrivateMessage(row) {
  if (!row) return null;
  const senderId = String(row.sender_id || row.senderId || '');
  const recipientId = String(row.recipient_id || row.recipientId || '');
  const id = String(row.id || crypto.randomUUID());
  const createdAt = privateMessageIso(row.created_at || row.createdAt);
  const rawReadAt = row.read_at || row.readAt || null;
  return {
    id,
    senderId,
    recipientId,
    body: String(row.body ?? row.messageBody ?? row.text ?? ''),
    createdAt,
    readAt: rawReadAt ? privateMessageIso(rawReadAt) : null
  };
}

async function createPrivateMessage(senderId, recipientId, body) {
  const from = String(senderId || '').trim();
  const to = String(recipientId || '').trim();
  const text = String(body ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();

  if (!from || !to) throw privateMessageBusinessError('Participante inválido.', 'INVALID_RECIPIENT');
  if (from === to) throw privateMessageBusinessError('Você não pode enviar uma mensagem para si mesmo.', 'INVALID_RECIPIENT');
  if (!text) throw privateMessageBusinessError('Escreva uma mensagem.', 'EMPTY_MESSAGE');
  if (text.length > PRIVATE_MESSAGE_MAX_LENGTH) {
    throw privateMessageBusinessError(`A mensagem pode ter no máximo ${PRIVATE_MESSAGE_MAX_LENGTH} caracteres.`, 'MESSAGE_TOO_LONG');
  }

  const message = {
    id: crypto.randomUUID(),
    senderId: from,
    recipientId: to,
    body: text,
    createdAt: new Date().toISOString(),
    readAt: null
  };

  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `INSERT INTO private_messages (id, sender_id, recipient_id, body, created_at)
         SELECT $1, $2, $3, $4, $5
         WHERE EXISTS (
           SELECT 1 FROM friends WHERE user_id = $2 AND friend_id = $3
         ) AND EXISTS (
           SELECT 1 FROM friends WHERE user_id = $3 AND friend_id = $2
         )`,
        [message.id, message.senderId, message.recipientId, message.body, message.createdAt]
      );
      if (result.rowCount === 0) {
        throw privateMessageBusinessError('Você só pode enviar mensagens para amigos.', 'FRIENDS_REQUIRED');
      }
      return message;
    } catch (error) {
      if (error && error.privateMessageBusiness) throw error;
      throw recordDbError(error, 'createPrivateMessage');
    }
  }

  await updateJsonFile(PRIVATE_MESSAGES_FILE, async (store) => {
    const users = await readJsonFile(USERS_FILE);
    const sender = users[from];
    const recipient = users[to];
    const areFriends = Boolean(
      sender
      && recipient
      && Array.isArray(sender.friends)
      && Array.isArray(recipient.friends)
      && sender.friends.includes(to)
      && recipient.friends.includes(from)
    );
    if (!areFriends) {
      throw privateMessageBusinessError('Você só pode enviar mensagens para amigos.', 'FRIENDS_REQUIRED');
    }

    const source = store && typeof store === 'object' && !Array.isArray(store) ? store : {};
    const messages = Array.isArray(source.messages) ? source.messages.slice() : [];
    messages.push(message);
    // O fallback local conserva as mensagens recentes para não crescer
    // indefinidamente. O Postgres mantém o histórico completo.
    const trimmed = messages.slice(-PRIVATE_MESSAGE_LIST_LIMIT * 20);
    return { ...source, messages: trimmed };
  });

  return message;
}

async function listPrivateMessages(userId, peerId, limit = 100) {
  const from = String(userId || '').trim();
  const peer = String(peerId || '').trim();
  const safeLimit = Math.max(1, Math.min(PRIVATE_MESSAGE_LIST_LIMIT, Math.floor(Number(limit) || 100)));

  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `SELECT id, sender_id, recipient_id, body, created_at, read_at
         FROM private_messages
         WHERE (sender_id = $1 AND recipient_id = $2)
            OR (sender_id = $2 AND recipient_id = $1)
         ORDER BY created_at DESC, id DESC
         LIMIT $3`,
        [from, peer, safeLimit]
      );
      return result.rows.map(normalizePrivateMessage).reverse();
    } catch (error) {
      throw recordDbError(error, 'listPrivateMessages');
    }
  }

  const store = await readJsonFile(PRIVATE_MESSAGES_FILE);
  const messages = Array.isArray(store && store.messages) ? store.messages : [];
  return messages
    .map(normalizePrivateMessage)
    .filter(message => message && (
      (message.senderId === from && message.recipientId === peer)
      || (message.senderId === peer && message.recipientId === from)
    ))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .slice(-safeLimit);
}

async function markPrivateMessagesRead(userId, peerId) {
  const user = String(userId || '').trim();
  const peer = String(peerId || '').trim();

  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `UPDATE private_messages
         SET read_at = NOW()
         WHERE recipient_id = $1 AND sender_id = $2 AND read_at IS NULL`,
        [user, peer]
      );
      return result.rowCount || 0;
    } catch (error) {
      throw recordDbError(error, 'markPrivateMessagesRead');
    }
  }

  let updated = 0;
  const now = new Date().toISOString();
  await updateJsonFile(PRIVATE_MESSAGES_FILE, (store) => {
    const source = store && typeof store === 'object' && !Array.isArray(store) ? store : {};
    const messages = Array.isArray(source.messages) ? source.messages : [];
    const next = messages.map(raw => {
      const message = normalizePrivateMessage(raw);
      if (!message || message.recipientId !== user || message.senderId !== peer || message.readAt) return raw;
      updated += 1;
      return { ...message, readAt: now };
    });
    return { ...source, messages: next };
  });
  return updated;
}

async function listPrivateMessageSummaries(userId) {
  const user = String(userId || '').trim();

  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `WITH relevant AS (
           SELECT pm.*,
                  CASE WHEN pm.sender_id = $1 THEN pm.recipient_id ELSE pm.sender_id END AS peer_id
           FROM private_messages pm
           WHERE pm.sender_id = $1 OR pm.recipient_id = $1
         ), latest AS (
           SELECT DISTINCT ON (peer_id) *
           FROM relevant
           ORDER BY peer_id, created_at DESC, id DESC
         )
         SELECT latest.id, latest.sender_id, latest.recipient_id, latest.body,
                latest.created_at, latest.read_at, latest.peer_id,
                (
                  SELECT COUNT(*)::INTEGER
                  FROM relevant unread
                  WHERE unread.peer_id = latest.peer_id
                    AND unread.recipient_id = $1
                    AND unread.read_at IS NULL
                ) AS unread_count
         FROM latest
         ORDER BY latest.created_at DESC, latest.id DESC`,
        [user]
      );
      return result.rows.map(row => ({
        peerId: row.peer_id,
        lastMessage: normalizePrivateMessage(row),
        unreadCount: Math.max(0, Number(row.unread_count) || 0)
      }));
    } catch (error) {
      throw recordDbError(error, 'listPrivateMessageSummaries');
    }
  }

  const store = await readJsonFile(PRIVATE_MESSAGES_FILE);
  const messages = Array.isArray(store && store.messages)
    ? store.messages.map(normalizePrivateMessage).filter(Boolean)
    : [];
  const grouped = new Map();
  for (const message of messages) {
    if (message.senderId !== user && message.recipientId !== user) continue;
    const peerId = message.senderId === user ? message.recipientId : message.senderId;
    const current = grouped.get(peerId);
    if (!current) {
      grouped.set(peerId, { peerId, lastMessage: message, unreadCount: message.recipientId === user && !message.readAt ? 1 : 0 });
      continue;
    }
    if (String(message.createdAt) > String(current.lastMessage.createdAt)) current.lastMessage = message;
    if (message.recipientId === user && !message.readAt) current.unreadCount += 1;
  }
  return Array.from(grouped.values())
    .sort((a, b) => String(b.lastMessage.createdAt).localeCompare(String(a.lastMessage.createdAt)));
}

/* ------------------------------------------------------------------
   Progresso do jogador (roadmap #6/#7)
   Moedas, XP, sequência do baú diário e estado das missões.
   Postgres: tabela player_progress. Fallback local: data/progress.json.
------------------------------------------------------------------ */

// Timestamp ISO (ou null) — usado pelo boost de XP do passe de temporada
function normalizeTimestamp(value) {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function normalizeDateKey(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    // A coluna DATE do Postgres chega como meia-noite NO fuso do servidor:
    // usa os componentes locais (o toISOString() deslocaria o dia).
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  const text = String(value).trim();
  if (!text) return null;
  // Data simples (YYYY-MM-DD): devolve como está
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return text.slice(0, 10);
  return parsed.toISOString().slice(0, 10);
}

function normalizePlayerProgress(row) {
  const source = row || {};
  const coins = Math.max(0, Math.floor(Number(source.coins) || 0));
  const xp = Math.max(0, Math.floor(Number(source.xp) || 0));
  const streak = Math.max(0, Math.floor(Number(source.dailyStreak ?? source.daily_streak) || 0));
  const matchesPlayed = Math.max(0, Math.floor(Number(source.matchesPlayed ?? source.matches_played) || 0));
  const wins = Math.max(0, Math.floor(Number(source.wins) || 0));
  const dailyClaims = source.dailyClaims ?? source.daily_claims;
  const missionState = source.missionState ?? source.mission_state;
  const processed = source.processedMatchIds ?? source.processed_match_ids;
  const seasonClaims = source.seasonClaims ?? source.season_claims;
  const xpBoostUntil = source.xpBoostUntil ?? source.xp_boost_until;
  const shopState = source.shopState ?? source.shop_state;

  return {
    userId: source.userId || source.user_id || '',
    coins,
    xp,
    // Cristais: moeda premium (aba "Preços em Reais" da loja)
    crystals: Math.max(0, Math.floor(Number(source.crystals) || 0)),
    dailyStreak: streak,
    lastDailyClaimDate: normalizeDateKey(source.lastDailyClaimDate ?? source.last_daily_claim_date),
    dailyClaims: dailyClaims && typeof dailyClaims === 'object' && !Array.isArray(dailyClaims) ? dailyClaims : {},
    missionState: missionState && typeof missionState === 'object' && !Array.isArray(missionState) ? missionState : {},
    processedMatchIds: Array.isArray(processed) ? processed.filter(item => typeof item === 'string') : [],
    matchesPlayed,
    wins,
    // Passe de temporada (roadmap #9)
    seasonId: source.seasonId || source.season_id || null,
    seasonXp: Math.max(0, Math.floor(Number(source.seasonXp ?? source.season_xp) || 0)),
    seasonClaims: Array.isArray(seasonClaims) ? seasonClaims.filter(item => typeof item === 'string') : [],
    streakFreezes: Math.max(0, Math.floor(Number(source.streakFreezes ?? source.streak_freezes) || 0)),
    compensationTokens: Math.max(0, Math.floor(Number(source.compensationTokens ?? source.compensation_tokens) || 0)),
    xpBoostUntil: normalizeTimestamp(xpBoostUntil),
    // Estado da loja: itens comprados, equipado e efeitos ativos
    shopState: shopState && typeof shopState === 'object' && !Array.isArray(shopState) ? shopState : {},
    createdAt: source.createdAt || source.created_at || new Date().toISOString(),
    updatedAt: source.updatedAt || source.updated_at || new Date().toISOString()
  };
}

// Lê o progresso do jogador (sem criar nada)
async function getPlayerProgress(userId) {
  if (!userId) return null;

  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        `SELECT user_id, coins, xp, daily_streak, last_daily_claim_date,
                daily_claims, mission_state, processed_match_ids,
                matches_played, wins, season_id, season_xp, season_claims,
                streak_freezes, compensation_tokens, xp_boost_until,
                crystals, shop_state, created_at, updated_at
         FROM player_progress
         WHERE user_id = $1`,
        [userId]
      );
      if (!result.rows.length) {
        const empty = normalizePlayerProgress({ user_id: userId });
        empty.createdAt = new Date().toISOString();
        empty.updatedAt = empty.createdAt;
        return empty;
      }
      return normalizePlayerProgress(result.rows[0]);
    } catch (error) {
      throw recordDbError(error, 'getPlayerProgress');
    }
  }

  const all = await readJsonFile(PROGRESS_FILE);
  const stored = all && all[userId] ? all[userId] : null;
  const progress = normalizePlayerProgress(stored || { user_id: userId });
  progress.userId = userId;
  return progress;
}

/**
 * Atualiza o progresso do jogador de forma atômica.
 * O updater recebe o progresso atual e devolve { progress, ... }.
 * No Postgres usa transação com SELECT ... FOR UPDATE; no JSON local
 * usa a fila de escrita do arquivo.
 */
async function updatePlayerProgress(userId, updater) {
  if (!userId) throw new Error('Usuário inválido.');
  if (typeof updater !== 'function') throw new Error('Atualização inválida.');

  if (useDatabase()) {
    const p = getPool();
    const client = await p.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO player_progress (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
        [userId]
      );
      const locked = await client.query(
        'SELECT * FROM player_progress WHERE user_id = $1 FOR UPDATE',
        [userId]
      );
      const current = normalizePlayerProgress(locked.rows[0] || { user_id: userId });
      current.userId = userId;

      const outcome = await updater(current);
      const next = normalizePlayerProgress((outcome && outcome.progress) || current);
      next.userId = userId;
      next.updatedAt = new Date().toISOString();

      await client.query(
        `UPDATE player_progress
         SET coins = $2,
             xp = $3,
             daily_streak = $4,
             last_daily_claim_date = $5,
             daily_claims = $6::jsonb,
             mission_state = $7::jsonb,
             processed_match_ids = $8::jsonb,
             matches_played = $9,
             wins = $10,
             season_id = $11,
             season_xp = $12,
             season_claims = $13::jsonb,
             streak_freezes = $14,
             compensation_tokens = $15,
             xp_boost_until = $16,
             crystals = $17,
             shop_state = $18::jsonb,
             updated_at = NOW()
         WHERE user_id = $1`,
        [
          userId,
          next.coins,
          next.xp,
          next.dailyStreak,
          next.lastDailyClaimDate,
          JSON.stringify(next.dailyClaims),
          JSON.stringify(next.missionState),
          JSON.stringify(next.processedMatchIds),
          next.matchesPlayed,
          next.wins,
          next.seasonId,
          next.seasonXp,
          JSON.stringify(next.seasonClaims),
          next.streakFreezes,
          next.compensationTokens,
          next.xpBoostUntil,
          next.crystals,
          JSON.stringify(next.shopState)
        ]
      );
      await client.query('COMMIT');
      return outcome;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) { /* ignora */ }
      throw recordDbError(error, 'updatePlayerProgress');
    } finally {
      client.release();
    }
  }

  // Fallback local: escrita serializada no arquivo progress.json
  let outcome = null;
  await updateJsonFile(PROGRESS_FILE, async (all) => {
    const data = all && typeof all === 'object' ? all : {};
    const current = normalizePlayerProgress(data[userId] || { user_id: userId });
    current.userId = userId;

    const result = await updater(current);
    outcome = result;

    const next = normalizePlayerProgress((result && result.progress) || current);
    next.userId = userId;
    next.updatedAt = new Date().toISOString();
    data[userId] = next;
    return data;
  });
  return outcome;
}

/* ------------------------------------------------------------------
   TORNEIOS COM HORÁRIO MARCADO (roadmap #10)
   Postgres: tabela tournament_editions. Fallback local:
   data/tournaments.json.
------------------------------------------------------------------ */

function normalizeTournamentEdition(row) {
  const source = row || {};
  // No Postgres a edição fica na coluna JSONB "state"; no fallback local
  // o próprio objeto já é a edição.
  const hasState = source.state && typeof source.state === 'object' && !Array.isArray(source.state);
  const state = hasState ? source.state : source;
  const startsAt = source.starts_at || source.startsAt || state.startsAt || null;
  const parsedStart = startsAt ? new Date(startsAt) : null;

  return {
    ...state,
    id: source.id || state.id || '',
    tournamentId: source.tournament_id || source.tournamentId || state.tournamentId || '',
    name: state.name || source.name || '',
    dayKey: state.dayKey || '',
    startsAt: parsedStart && !Number.isNaN(parsedStart.getTime()) ? parsedStart.toISOString() : null,
    slots: Number(state.slots) || Number(source.slots) || 0,
    status: source.status || state.status || 'scheduled',
    entrants: Array.isArray(state.entrants) ? state.entrants : [],
    size: Number(state.size) || 0,
    rounds: Array.isArray(state.rounds) ? state.rounds : [],
    winnerId: state.winnerId || null,
    placements: state.placements && typeof state.placements === 'object' ? state.placements : {},
    createdAt: state.createdAt || source.created_at || new Date().toISOString(),
    updatedAt: state.updated_at ? new Date(state.updated_at).toISOString() : (state.updatedAt || new Date().toISOString())
  };
}

// Todas as edições salvas (usado pelo agendador do servidor)
async function listTournamentEditions() {
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        'SELECT * FROM tournament_editions ORDER BY starts_at ASC'
      );
      return result.rows.map(normalizeTournamentEdition);
    } catch (error) {
      throw recordDbError(error, 'listTournamentEditions');
    }
  }

  const all = await readJsonFile(TOURNAMENTS_FILE);
  const data = all && typeof all === 'object' && !Array.isArray(all) ? all : {};
  return Object.keys(data)
    .map(key => normalizeTournamentEdition({ ...data[key], id: (data[key] && data[key].id) || key }))
    .sort((a, b) => new Date(a.startsAt || 0) - new Date(b.startsAt || 0));
}

async function getTournamentEdition(id) {
  if (!id) return null;
  if (useDatabase()) {
    try {
      const p = getPool();
      const result = await p.query(
        'SELECT * FROM tournament_editions WHERE id = $1',
        [id]
      );
      return result.rows.length ? normalizeTournamentEdition(result.rows[0]) : null;
    } catch (error) {
      throw recordDbError(error, 'getTournamentEdition');
    }
  }

  const all = await readJsonFile(TOURNAMENTS_FILE);
  const data = all && typeof all === 'object' && !Array.isArray(all) ? all : {};
  const row = data[id];
  return row ? normalizeTournamentEdition({ ...row, id }) : null;
}

// Salva (cria ou atualiza) uma edição de torneio
async function saveTournamentEdition(edition) {
  if (!edition || !edition.id) throw new Error('Edição de torneio inválida.');
  const payload = { ...edition, updatedAt: new Date().toISOString() };

  if (useDatabase()) {
    try {
      const p = getPool();
      await p.query(
        `INSERT INTO tournament_editions (id, tournament_id, starts_at, status, state, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE
           SET tournament_id = EXCLUDED.tournament_id,
               starts_at = EXCLUDED.starts_at,
               status = EXCLUDED.status,
               state = EXCLUDED.state,
               updated_at = NOW()`,
        [
          payload.id,
          payload.tournamentId || '',
          payload.startsAt || new Date().toISOString(),
          payload.status || 'scheduled',
          JSON.stringify(payload)
        ]
      );
      return payload;
    } catch (error) {
      throw recordDbError(error, 'saveTournamentEdition');
    }
  }

  await updateJsonFile(TOURNAMENTS_FILE, (all) => {
    const data = all && typeof all === 'object' && !Array.isArray(all) ? all : {};
    data[payload.id] = payload;
    return data;
  });
  return payload;
}

/* ------------------------------------------------------------------
   Envio de notificação interna (usado pelo server.js)
------------------------------------------------------------------ */
function sendToUserInternal(userId, message) {
  // Placeholder: o server.js tem sua própria sendToUser
  return false;
}

/* ------------------------------------------------------------------
   Exportações
------------------------------------------------------------------ */
module.exports = {
  useDatabase,
  ensureDataFiles,
  getDbStatus,
  DEFAULT_PRIMARY_COLOR,
  DEFAULT_SECONDARY_COLOR,
  DEFAULT_TERTIARY_COLOR,
  normalizeUser,
  normalizeUserFromDb,
  PAID_TEST_EMAILS,
  DEV_TEST_ACCOUNTS,
  DEV_TEST_EMAILS,
  isPaidEmail,
  getUserById,
  getUserByEmail,
  getUserProfile,
  searchUsersByQuery,
  createOrUpdateUserFromGoogle,
  updateUserProfile,
  activatePremium,
  createPayment,
  getPayment,
  findPaymentByGatewayRef,
  updatePayment,
  listPaymentsForUser,
  createSession,
  getSessionUser,
  destroySession,
  pruneExpiredSessions,
  createMatchRecord,
  listMatchRecords,
  listMatchRecordsForUser,
  getMatchWinRate,
  countMatchRecords,
  countRegisteredPlayers,
  getLeagueStanding,
  ensureLeagueStanding,
  saveLeagueStanding,
  listLeagueStandingsByTier,
  getLeagueTierRank,
  getPlayerProgress,
  updatePlayerProgress,
  listTournamentEditions,
  getTournamentEdition,
  saveTournamentEdition,
  getFriends,
  getSentRequests,
  getReceivedRequests,
  getRelation,
  sendFriendRequest,
  acceptFriendRequest,
  declineFriendRequest,
  cancelFriendRequest,
  removeFriend,
  createPrivateMessage,
  listPrivateMessages,
  markPrivateMessagesRead,
  listPrivateMessageSummaries,
  PRIVATE_MESSAGE_MAX_LENGTH,
  sendToUserInternal,
  readJsonFileSync,
  USERS_FILE,
  SESSIONS_FILE,
  MATCHES_FILE,
  DATA_DIR,
  LOCAL_DB_FILE,
  clearAllMatchRecords,
  clearMatchRecordsForUser
};