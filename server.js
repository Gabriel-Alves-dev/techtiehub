// Techtie Hub — o escritório central.
// Contas com login; cada conta tem o seu escritório (office.js): salas, mesas, agentes,
// conversas, memória e sessões dos agentes. O hub serve a interface (public/) e a API,
// mas NÃO roda o Claude nem mexe em pastas: isso é trabalho dos conectores
// (conector.js), um em cada PC, pareados com a conta. Por padrão o hub sobe com um
// conector embutido para este PC (modo local).
const http = require('http');
const fs = require('fs');
const path = require('path');
const git = require('./git');
const { Auth, token, shortCode } = require('./auth');
const { Community } = require('./community');
const { Tasks, briefOf } = require('./tasks');
const { Monitor } = require('./monitor');
const { Office, HttpError, STATUSES, FLOORS, AREAS, WALLS, DECOR, MAX_DECOR } = require('./office');
const conector = require('./conector');
const { createZip } = require('./zip');
const { Secrets, isMask, mask } = require('./secrets');

// ---------- Pacote do conector (baixado pelo navegador) ----------
// Os arquivos que rodam no PC + o atalho de Windows (pacote/) + a configuração com o
// endereço do hub e um código de pareamento. Arquivos de Windows vão com CRLF.
const { FILES: PACKAGE_FILES, versionOf } = require('./connector-files');
// versão do conector que este hub entrega; conectores diferentes se atualizam sozinhos
const CONNECTOR_VERSION = versionOf(__dirname);
const PACKAGE_EXTRAS = ['Iniciar Techtie.bat', 'baixar-node.ps1', 'LEIA-ME.txt'];

// package.json do conector: só o SDK do Claude
function packageJsonFor() {
  const sdk = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).dependencies['@anthropic-ai/claude-agent-sdk'];
  const zod = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).dependencies.zod;
  return JSON.stringify({ name: 'techtie-conector', private: true, dependencies: { '@anthropic-ai/claude-agent-sdk': sdk, ...(zod && { zod }) } }, null, 2);
}

function connectorPackage(hub, code) {
  const root = 'Techtie Conector/';
  const crlf = (s) => s.replace(/\r?\n/g, '\r\n');
  return createZip([
    ...PACKAGE_FILES.map((f) => ({ name: root + f, data: fs.readFileSync(path.join(__dirname, f)) })),
    ...PACKAGE_EXTRAS.map((f) => ({ name: root + f, data: crlf(fs.readFileSync(path.join(__dirname, 'pacote', f), 'utf8')) })),
    { name: root + 'package.json', data: packageJsonFor() },
    { name: root + 'conector-config.json', data: JSON.stringify({ hub, code }, null, 2) },
  ]);
}

const PORT = process.env.PORT || 4321;
const HOST = process.env.HUB_HOST || '127.0.0.1'; // na VPS: atrás de um proxy HTTPS (ver docs)
const EMBEDDED = process.env.HUB_SEM_CONECTOR !== '1'; // conector deste PC dentro do hub
const PUBLIC_URL = process.env.HUB_PUBLIC_URL || null; // ex.: https://hub.seudominio.com
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.dirname(process.env.HUB_DATA || path.join(__dirname, 'data', 'state.json'));
const COOKIE = 'hub_sessao';

const EXPOSED = !['127.0.0.1', 'localhost', '::1'].includes(HOST); // acessível de fora desta máquina
const TRUST_PROXY = process.env.HUB_TRUST_PROXY === '1'; // atrás de proxy (Coolify/Traefik): IP real vem no X-Forwarded-For

// Exposto na rede, a PRIMEIRA conta exige um código de instalação (HUB_SETUP_CODE ou um
// gerado e mostrado nos logs) — senão quem achasse o endereço antes poderia tomar o hub.
const secrets = new Secrets(DATA_DIR);
const auth = new Auth(DATA_DIR, { setupCode: process.env.HUB_SETUP_CODE || (EXPOSED ? shortCode() : null) });
const community = new Community(DATA_DIR, auth);
const tasks = new Tasks(DATA_DIR, auth, (...a) => community.push(...a));
const monitor = new Monitor(DATA_DIR); // resumos que a VPS envia (nível do hub, só a dona vê)
const LOCAL_ENV = EMBEDDED ? conector.loadEnv() : null;

// ---------- Escritórios ----------
const offices = new Map();
function getOffice(id) {
  if (!offices.has(id)) {
    const o = new Office(id, path.join(DATA_DIR, 'offices', id), { legacyEnvId: LOCAL_ENV?.id, connectorVersion: CONNECTOR_VERSION, secrets });
    o.onIdle = (projectId) => processQueue(o, projectId); // mesa livre: próxima demanda da fila
    offices.set(id, o);
  }
  return offices.get(id);
}

// Cria o escritório de uma conta nova. A primeira conta herda os dados de antes das
// contas existirem (data/state.json, data/chats, data/sessions).
function createOfficeDir() {
  const id = 'o' + token(6);
  const dir = path.join(DATA_DIR, 'offices', id);
  fs.mkdirSync(dir, { recursive: true });
  if (!auth.hasUsers()) {
    for (const name of ['state.json', 'chats', 'sessions']) {
      const from = path.join(DATA_DIR, name);
      if (fs.existsSync(from)) fs.renameSync(from, path.join(dir, name));
    }
    fs.rmSync(path.join(DATA_DIR, 'hub.json'), { force: true }); // chave antiga dos conectores
  }
  return id;
}

// ---------- Utilidades HTTP ----------
// limit: rotas sem login aceitam pouco; com login, importação e sessões podem ser grandes
function readBody(req, limit = 200e6) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > limit) {
        reject(new Error('requisição grande demais'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

function send(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';')
  .map((c) => c.trim().split('=')).filter(([k]) => k).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const isHttps = (req) => req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https' || PUBLIC_URL?.startsWith('https');
const publicUrl = (req) => PUBLIC_URL || `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}`;
const bearer = (req) => String(req.headers.authorization || '').replace(/^Bearer /, '') || null;
const clientIp = (req) => String((TRUST_PROXY && req.headers['x-forwarded-for']) || req.socket.remoteAddress).split(',')[0].trim();

function setSession(req, res, value) {
  const parts = [`${COOKIE}=${value ? encodeURIComponent(value) : ''}`, 'Path=/', 'HttpOnly', 'SameSite=Lax',
    `Max-Age=${value ? 30 * 86400 : 0}`];
  if (isHttps(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

// ---------- Conector embutido (modo local) ----------
let embeddedStarted = false;
function startEmbedded(officeId) {
  if (!EMBEDDED || embeddedStarted) return;
  embeddedStarted = true;
  const hub = `http://127.0.0.1:${PORT}`;
  const hubFile = path.join(DATA_DIR, 'hub.json');
  let saved = conector.readJson(hubFile);
  const valid = saved?.embeddedToken && auth.connectorFor(saved.embeddedToken)?.officeId === officeId;
  if (!valid) {
    saved = { embeddedToken: auth.issueConnector(officeId, LOCAL_ENV.id, LOCAL_ENV.name) };
    conector.writeJson(hubFile, saved);
  }
  // o hub-hook.js deste PC usa a mesma configuração (só sobrescreve se apontar para este hub)
  const cfg = conector.readJson(conector.CONFIG_FILE);
  if (!cfg || /^http:\/\/(127\.0\.0\.1|localhost):/.test(cfg.hub || '')) {
    conector.writeJson(conector.CONFIG_FILE, { hub, token: saved.embeddedToken });
  }
  conector.start({ hub, token: saved.embeddedToken, embedded: true, log: (...a) => console.log('[conector]', ...a) });
}

// ---------- Contas ----------
async function authApi(req, res, action, body) {
  const session = cookies(req)[COOKIE];
  const user = auth.userForSession(session);

  if (action === 'status') {
    return send(res, 200, { setup: !auth.hasUsers(), setupCode: !auth.hasUsers() && !!auth.setupCode, user: auth.publicUser(user) });
  }

  if (action === 'signup' && req.method === 'POST') {
    const first = !auth.hasUsers();
    const officeId = createOfficeDir();
    let created;
    try {
      created = auth.createUser({ ...body, officeId }, clientIp(req));
    } catch (e) {
      fs.rmSync(path.join(DATA_DIR, 'offices', officeId), { recursive: true, force: true });
      return send(res, 400, { error: e.message });
    }
    setSession(req, res, auth.startSession(created.id));
    if (first) startEmbedded(officeId); // o dono deste computador
    return send(res, 201, { user: auth.publicUser(created) });
  }

  if (action === 'login' && req.method === 'POST') {
    try {
      setSession(req, res, auth.login(body.email, body.password, clientIp(req)));
    } catch (e) {
      return send(res, 401, { error: e.message });
    }
    return send(res, 200, { ok: true });
  }

  if (action === 'logout' && req.method === 'POST') {
    auth.logout(session);
    setSession(req, res, null);
    return send(res, 200, { ok: true });
  }

  if (!user) return send(res, 401, { error: 'faça login' });

  if (action === 'password' && req.method === 'POST') {
    try {
      auth.changePassword(user.id, body.current, body.next);
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
    setSession(req, res, auth.startSession(user.id)); // as outras sessões caíram; esta continua
    return send(res, 200, { ok: true });
  }

  if (action === 'invite' && req.method === 'POST') return send(res, 201, auth.createInvite(user.id));

  send(res, 404, { error: 'rota desconhecida' });
}

// ---------- Rotas dos conectores (autenticadas pelo token do PC) ----------
async function connectorApi(req, res, url, op, sub) {
  if (op === 'pair' && req.method === 'POST') {
    const body = await readBody(req, 10e3);
    try {
      return send(res, 200, { token: auth.pair(body.code, req.headers['x-hub-env'], body.name, clientIp(req)) });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  const c = auth.connectorFor(bearer(req));
  const envId = req.headers['x-hub-env'];
  if (!c || c.envId !== envId) return send(res, 401, { error: 'este PC não está pareado com o hub (ou foi removido)' });
  const o = getOffice(c.officeId);

  if (op === 'stream' && req.method === 'GET') {
    const name = String(url.searchParams.get('name') || 'PC').slice(0, 40);
    const version = String(url.searchParams.get('v') || '').slice(0, 20) || null; // conectores antigos não mandam
    auth.touchConnector(bearer(req));
    o.state.environments[envId] = { name, lastSeen: Date.now() };
    o.connectors.attach(envId, name, req, res, version);
    // demandas que esperavam um PC com a pasta (depois do live-sync, para não atropelar)
    setTimeout(() => Object.keys(o.state.queue).forEach((pid) => processQueue(o, pid)), 3000);
    // desatualizado: avisa para ele se atualizar (conectores antigos ignoram — precisam baixar de novo)
    if (version !== CONNECTOR_VERSION) res.write(`event: update\ndata: ${JSON.stringify({ version: CONNECTOR_VERSION })}\n\n`);
    o.onReconnect(envId);
    o.save();
    o.backfillRepos(envId);
    return;
  }

  // ferramentas da secretária: só para uma mesa marcada como secretária neste escritório
  if (op === 'office') {
    const body = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readBody(req);
    // quem está chamando: a mesa do agente (mesa_id); algumas ferramentas são só da secretária
    const me = o.state.projects.find((p) => p.id === (body.mesa_id || body.secretaria));
    if (!me) return send(res, 403, { error: 'mesa desconhecida' });
    const isSec = me.role === 'secretaria';
    if (['desk', 'delegate', 'note', ...TEAM_TOOLS].includes(sub) && !isSec) return send(res, 403, { error: 'só a secretária usa esta ferramenta' });
    const meAgent = o.agentOf(me.id)?.name || null;
    if (sub === 'memory') {
      const mem = o.state.officeMemory;
      return send(res, 200, {
        notasGerais: mem.general || '(vazio)',
        projetos: Object.fromEntries(Object.entries(mem.projects).map(([id, b]) => [o.state.projects.find((p) => p.id === id)?.name || id, b.text])),
      });
    }
    // cofre de notas: todas as mesas (e a secretária) buscam, leem e escrevem
    if (sub === 'vault-search') return send(res, 200, o.vault.search(body.consulta));
    if (sub === 'vault-read') {
      const f = o.vault.find(body.nota);
      return f.error ? send(res, 404, { error: f.error }) : send(res, 200, { titulo: f.note.title, pasta: f.note.folder || '', texto: f.note.body });
    }
    if (sub === 'vault-write' && req.method === 'POST') {
      const texto = String(body.texto || '').trim();
      if (!texto) return send(res, 400, { error: 'texto vazio' });
      // nota nova sem pasta vai para a pasta da mesa; existente (inclusive memórias) mantém a dela
      const r = o.vault.write({ title: body.titulo, folder: body.pasta, defaultFolder: me.name, body: texto, append: body.acrescentar === true || body.acrescentar === 'true', by: meAgent });
      if (r.error) return send(res, 400, { error: r.error });
      o.addLog(o.agentOf(me.id)?.id || null, me.id, `Nota salva no cofre: ${r.title}`);
      return send(res, 200, { ok: true, titulo: r.title });
    }
    if (sub === 'report' && req.method === 'POST') {
      const texto = String(body.texto || '').trim();
      if (!texto) return send(res, 400, { error: 'relatório vazio' });
      (o.state.reports[o.day()] ??= {})[me.id] = { text: texto.slice(0, 20000), at: Date.now(), agent: meAgent };
      o.chats.push(me.id, 'system', '📋 Relatório do dia enviado para a secretária.');
      o.addLog(o.agentOf(me.id)?.id || null, me.id, 'Relatório do dia enviado');
      o.save();
      return send(res, 200, { ok: true, mensagem: 'Relatório enviado para a secretária.' });
    }
    if (sub === 'project-memory' && req.method === 'POST') {
      const texto = String(body.texto || '').trim();
      if (!texto) return send(res, 400, { error: 'memória vazia' });
      o.chats.setMemory(me.id, texto);
      if (body.enviar !== false && body.enviar !== 'false') {
        o.state.officeMemory.projects[me.id] = { text: texto.slice(0, 20000), at: Date.now(), agent: meAgent };
      }
      o.addLog(o.agentOf(me.id)?.id || null, me.id, 'Memória do projeto atualizada pelo agente');
      o.save();
      return send(res, 200, { ok: true });
    }
    if (sub === 'inbox' && req.method === 'POST') {
      const mensagem = String(body.mensagem || '').trim();
      if (!mensagem) return send(res, 400, { error: 'recado vazio' });
      o.state.inbox.push({ projectId: me.id, agent: meAgent, text: mensagem.slice(0, 4000), at: Date.now() });
      o.state.inbox.splice(0, Math.max(0, o.state.inbox.length - 200));
      o.chats.push(me.id, 'system', '✉️ Recado deixado para a secretária.');
      o.save();
      return send(res, 200, { ok: true, mensagem: 'Recado deixado; a secretária vê no próximo pedido dela.' });
    }
    // a secretária vê as outras secretárias também (só não vê a si mesma); mesa de projeto continua só com as mesas de projeto
    if (sub === 'desks') return send(res, 200, o.roster().filter((d) => d.id !== me.id && (isSec || !d.secretaria)));
    if (sub === 'desk') {
      const found = o.findDesk(body.q, { withSecretaries: true, except: me.id });
      if (found.error) return send(res, 404, { error: found.error });
      const p = found.project;
      const chat = o.chats.get(p.id);
      return send(res, 200, {
        ...o.roster().find((d) => d.id === p.id),
        memoria: chat.memory || '(vazia)',
        memoriaNoEscritorio: o.state.officeMemory.projects[p.id]?.text || null,
        ultimasMensagens: chat.entries.slice(-12).map((e) => `${e.role}: ${String(e.text).slice(0, 400)}`),
      });
    }
    if (sub === 'delegate' && req.method === 'POST') {
      const found = o.findDesk(body.mesa, { withSecretaries: true, except: me.id });
      if (found.error) return send(res, 404, { error: found.error });
      const pedido = String(body.pedido || '').trim();
      if (!pedido) return send(res, 400, { error: 'o pedido está vazio' });
      // entre secretárias, quem recebe precisa saber quem mandou (e não devolver a demanda)
      const from = found.project.role === 'secretaria' ? `secretária ${meAgent || me.name}` : 'secretária';
      const r = await delegate(o, found.project, pedido, { from, preferredEnv: envId });
      return send(res, 200, { mesa: found.project.name, agente: o.agentOf(found.project.id)?.name || null, ...r });
    }
    if (sub === 'reports') return send(res, 200, o.state.reports[body.dia || o.day()] || {});

    // equipe e tarefas: a secretária age em nome do dono do escritório
    if (TEAM_TOOLS.includes(sub)) {
      const owner = auth.db.users.find((u) => u.offices.includes(o.id));
      if (!owner) return send(res, 404, { error: 'escritório sem dono' });
      try {
        return send(res, 200, await secretaryTeamTool(o, owner, sub, body));
      } catch (e) {
        return send(res, e instanceof HttpError ? e.code : 400, { error: e.message });
      }
    }
    if (sub === 'note' && req.method === 'POST') {
      const nota = String(body.nota || '').trim();
      if (!nota) return send(res, 400, { error: 'nota vazia' });
      const mem = o.state.officeMemory;
      mem.general = `${(mem.general || '').trim()}\n- (${o.day()}) ${nota}`.trim();
      o.save();
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'ferramenta desconhecida' });
  }

  // arquivos novos para o conector se atualizar
  if (op === 'update' && req.method === 'GET') {
    const files = Object.fromEntries(PACKAGE_FILES.map((f) => [f, fs.readFileSync(path.join(__dirname, f), 'utf8')]));
    return send(res, 200, { version: CONNECTOR_VERSION, files, packageJson: packageJsonFor() });
  }

  const body = await readBody(req);
  if (op === 'reply') {
    o.connectors.reply(body);
    return send(res, 200, { ok: true });
  }

  if (op === 'event') {
    const { type, projectId } = body;
    if (type === 'live-sync') {
      o.syncLive(envId, body.lives || {});
      return send(res, 200, { ok: true });
    }
    // limite de uso da conta Claude deste PC (barra no topo)
    if (type === 'usage') {
      o.setUsage(envId, body.usage || {});
      return send(res, 200, { ok: true });
    }
    if (!o.state.projects.some((p) => p.id === projectId)) return send(res, 200, { ignored: true });
    if (type === 'chat-push') o.chats.push(projectId, body.role, body.text, [].concat(body.images || []).filter((n) => o.hasUpload(n)));
    else if (type === 'chat-update') o.chats.update(projectId, body.fields || {});
    else if (type === 'status') o.setStatus(projectId, body.status, body.message, body.log);
    else if (type === 'live') {
      o.setLive(projectId, body.live, envId);
      o.broadcast(null, o.snapshot());
    }
    return send(res, 200, { ok: true });
  }

  if (op === 'sessions') {
    // sessões do Claude espelhadas no hub (ver remote-store.js / session-store.js)
    if (sub === 'append') await o.sessions.append(body.key, body.entries || []);
    else if (sub === 'load') return send(res, 200, await o.sessions.load(body.key));
    else if (sub === 'subkeys') return send(res, 200, await o.sessions.listSubkeys(body.key));
    else if (sub === 'delete') await o.sessions.delete(body.key);
    else if (sub === 'has') return send(res, 200, o.sessions.has(body.sessionId));
    else return send(res, 404, { error: 'operação desconhecida' });
    return send(res, 200, null);
  }

  send(res, 404, { error: 'rota desconhecida' });
}

// ---------- Rotas do navegador (escritório da conta logada) ----------
const newId = (prefix) => prefix + token(6);

// imagens aceitas nos pedidos (as mesmas da API do Claude) → extensão do arquivo guardado
const IMAGE_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
const MAX_IMAGES = 6;
// '' = perguntar; acceptEdits = edita sem pedir; auto = o Claude decide; bypassPermissions = nunca pede
const PERMISSION_MODES = ['', 'acceptEdits', 'auto', 'bypassPermissions'];

function pick(obj, fields) {
  const out = {};
  for (const f of fields) if (obj[f] !== undefined) out[f] = obj[f];
  return out;
}

const FIELDS = {
  projects: ['name', 'description', 'color', 'agentId', 'roomId', 'permissionMode', 'role'], // pasta: tratada à parte (uma por PC)
  agents: ['name', 'role', 'shirt', 'hair', 'skin', 'hairStyle', 'accessory', 'outfit', 'second', 'pants', 'shoe', 'home', 'status', 'message', 'model', 'effort'],
  rooms: ['name', 'kind', 'cols', 'floor', 'wall', 'decor', 'slots', 'areas'],
};

// Aceita id ou nome (sem diferenciar maiúsculas), para facilitar o uso por scripts.
function find(list, key) {
  if (!key) return null;
  const k = String(key).toLowerCase();
  return list.find((x) => x.id === key || x.name.toLowerCase() === k) || null;
}

// Uma mesa tem no máximo um agente: ao atribuir, libera a mesa anterior do agente.
function assign(o, project, agentId) {
  if (agentId) for (const p of o.state.projects) if (p.agentId === agentId && p !== project) p.agentId = null;
  project.agentId = agentId || null;
}

function report(o, body, res) {
  const agent = find(o.state.agents, body.agent);
  if (!agent) return send(res, 404, { error: `agente "${body.agent}" não encontrado` });
  if (body.status && !STATUSES.includes(body.status)) return send(res, 400, { error: `status inválido; use: ${STATUSES.join(', ')}` });
  if (body.project) {
    const project = find(o.state.projects, body.project);
    if (!project) return send(res, 404, { error: `projeto "${body.project}" não encontrado` });
    assign(o, project, agent.id);
  }
  if (body.status) agent.status = body.status;
  if (body.message !== undefined) agent.message = String(body.message).slice(0, 200);
  const desk = o.state.projects.find((p) => p.agentId === agent.id);
  o.addLog(agent.id, desk?.id ?? null, `[${agent.status}] ${agent.message || ''}`.trim());
  o.save();
  return send(res, 200, agent);
}

// ---------- Começar um pedido numa mesa (chat, delegação da secretária, fila) ----------
const SECRETARY_FOLDER = '@secretaria'; // a secretária não precisa de pasta: o conector usa uma dele

const folderFor = (project, envId) => project.folders?.[envId] || (project.role === 'secretaria' ? SECRETARY_FOLDER : null);

// O que o conector precisa saber da mesa para rodar o pedido.
function briefFor(o, project, folder) {
  const agent = o.agentOf(project.id);
  return {
    id: project.id, name: project.name, description: project.description, folder,
    model: agent?.model || '', effort: agent?.effort || '', permissionMode: project.permissionMode || '',
    mcpServers: o.mcpFor(project.id), // servidores MCP do hub para esta mesa (segredos abertos, só para o conector)
    plugins: o.pluginsFor(project.id), // plugins do Claude Code: o conector clona o repositório
    env: o.varsFor(project.id), // variáveis do escritório (abertas, só para o conector)
    // todo agente sabe onde está: a secretária recebe a visão do escritório; os outros, a da sua mesa
    office: {
      role: project.role === 'secretaria' ? 'secretaria' : 'mesa',
      context: [project.role === 'secretaria' ? o.secretaryContext(project.id) + teamContext(o) : o.deskContext(project.id), o.varsContext(project.id)]
        .filter(Boolean).join('\n\n'),
    },
  };
}

async function startRun(o, project, envId, text, { images = [], imageRefs = [] } = {}) {
  const folder = folderFor(project, envId);
  if (!folder) throw new HttpError(400, `defina a pasta desta mesa no PC "${o.envName(envId)}" em ⚙ Mesa`);
  o.live[project.id] = { running: true, pending: null, envId }; // reserva a mesa até o conector confirmar
  const worker = o.state.agents.find((a) => a.id === project.agentId);
  if (worker?.home) { worker.home = false; o.save(); } // pedido novo chama o agente de volta ao escritório
  try {
    await o.connectors.rpc(envId, 'run', { project: briefFor(o, project, folder), text, chat: o.chats.get(project.id), images, imageRefs }, 60000);
  } catch (e) {
    delete o.live[project.id];
    o.broadcast(null, o.snapshot());
    throw e;
  }
}

// PC para uma demanda delegada: o da secretária, se a mesa tiver pasta lá; senão outro PC conectado com a pasta.
function envForDesk(o, project, preferred) {
  const online = Object.keys(o.connectors.online());
  if (preferred && online.includes(preferred) && folderFor(project, preferred)) return preferred;
  return online.find((e) => folderFor(project, e)) || null;
}

// Passa uma demanda para a mesa: começa agora ou entra na fila (e começa sozinha depois).
async function delegate(o, project, text, { from = 'secretária', preferredEnv } = {}) {
  const msg = `📨 Demanda da ${from}:\n\n${text}`;
  const envId = !o.live[project.id] && envForDesk(o, project, preferredEnv);
  if (envId) {
    try {
      await startRun(o, project, envId, msg);
      o.addLog(null, project.id, `Demanda da ${from} passada para ${project.name}`);
      o.save();
      return { iniciada: true, pc: o.envName(envId) };
    } catch {} // não conseguiu começar: vai para a fila
  }
  (o.state.queue[project.id] ??= []).push({ text: msg, from, at: Date.now(), preferredEnv });
  const busy = !!o.live[project.id];
  o.chats.push(project.id, 'system', `📨 Demanda da ${from} na fila: começa sozinha quando ${busy ? 'a tarefa atual terminar' : 'um PC com a pasta desta mesa conectar'}.`);
  o.addLog(null, project.id, `Demanda da ${from} na fila de ${project.name}`);
  o.save();
  return { naFila: true, posicao: o.state.queue[project.id].length, motivo: busy ? 'a mesa está trabalhando' : 'nenhum PC conectado tem a pasta desta mesa' };
}

async function processQueue(o, projectId) {
  const q = o.state.queue[projectId];
  const project = o.state.projects.find((p) => p.id === projectId);
  if (!q?.length || !project || o.live[projectId]) return;
  const next = q[0];
  const envId = envForDesk(o, project, next.preferredEnv);
  if (!envId) return;
  q.shift();
  if (!q.length) delete o.state.queue[projectId];
  try {
    await startRun(o, project, envId, next.text);
  } catch {
    (o.state.queue[projectId] ??= []).unshift(next);
  }
  o.save();
}

// ---------- Servidores MCP ----------
const mcpScans = new Map(); // resultados de "procurar neste PC" (com segredos) — nunca vão para o navegador

const MCP_TYPES = ['http', 'sse', 'stdio'];
// tolera o formato do .mcp.json colado linha a linha: "Authorization": "Bearer …",
const unquote = (s) => String(s ?? '').trim().replace(/,$/, '').trim().replace(/^(["'])(.*)\1$/, '$2');
const strMap = (m) => Object.fromEntries(Object.entries(m && typeof m === 'object' ? m : {})
  .map(([k, v]) => [unquote(k), unquote(v)]).filter(([k]) => /^[\w.-]{1,80}$/.test(k)));

function mcpValidate(o, body, current) {
  const name = body.name ?? current?.name;
  if (!/^[\w-]{1,40}$/.test(String(name || ''))) throw new HttpError(400, 'nome do servidor: só letras, números, _ e - (até 40)');
  if (o.state.mcpServers.some((s) => s.name === name && s !== current)) throw new HttpError(400, `já existe um servidor "${name}"`);
  const type = body.type ?? current?.type;
  if (!MCP_TYPES.includes(type)) throw new HttpError(400, 'tipo inválido (http, sse ou stdio)');
  if (body.projects !== undefined && body.projects !== 'all' &&
    !(Array.isArray(body.projects) && body.projects.every((id) => o.state.projects.some((p) => p.id === id)))) {
    throw new HttpError(400, 'lista de mesas inválida');
  }
}

// segredos: valor mascarado ("••••") = manter o que já estava guardado
function mergeSecretMap(next, old = {}) {
  const out = {};
  for (const [k, v] of Object.entries(strMap(next))) out[k] = isMask(v) ? old[k] : secrets.encrypt(v);
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
}

// ---------- Variáveis de ambiente do escritório ----------
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// mudariam o funcionamento do sistema ou do próprio Claude no PC
const VAR_RESERVED = /^(PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|SYSTEMROOT|COMSPEC|NODE_OPTIONS|(ANTHROPIC|CLAUDE)_\w*)$/i;

function varsApi(res, o, id, method, body) {
  const vars = o.state.vars;
  if (!id && method === 'GET') return send(res, 200, o.varsPublic());
  const v = id ? vars.find((x) => x.id === id) : null;
  if (id && !v) return send(res, 404, { error: 'variável não encontrada' });
  if (v && method === 'DELETE') {
    vars.splice(vars.indexOf(v), 1);
    o.save();
    return send(res, 200, { ok: true });
  }
  if (!(method === 'POST' && !id) && !(method === 'PATCH' && v)) return send(res, 405, { error: 'método não permitido' });
  const name = String(body.name ?? v?.name ?? '').trim();
  if (!VAR_NAME.test(name)) throw new HttpError(400, 'nome: letras, números e _, sem espaços nem acentos, começando com letra (ex.: BITRIX_WEBHOOK)');
  if (VAR_RESERVED.test(name)) throw new HttpError(400, `"${name}" é usado pelo sistema ou pelo Claude: escolha outro nome`);
  if (vars.some((x) => x !== v && x.name.toUpperCase() === name.toUpperCase())) throw new HttpError(400, `já existe a variável ${name}`);
  if (body.projects !== undefined && body.projects !== 'all' &&
    !(Array.isArray(body.projects) && body.projects.every((pid) => o.state.projects.some((p) => p.id === pid)))) {
    throw new HttpError(400, 'lista de mesas inválida');
  }
  // valor mascarado ("••••") ou ausente na edição = manter o guardado
  const value = body.value === undefined || isMask(body.value) ? '' : String(body.value).trim();
  if (!v && !value) throw new HttpError(400, 'informe o valor');
  if (value.length > 20000) throw new HttpError(400, 'valor grande demais');
  const target = v || { id: 'v' + token(6), createdAt: Date.now() };
  Object.assign(target, {
    name,
    description: String(body.description ?? target.description ?? '').trim().slice(0, 200),
    projects: body.projects ?? target.projects ?? 'all',
  });
  if (value) target.value = secrets.encrypt(value);
  if (!v) vars.push(target);
  o.save();
  return send(res, v ? 200 : 201, { ok: true });
}

function mcpCreate(o, body) {
  mcpValidate(o, body, null);
  const s = {
    id: 'm' + token(6), name: body.name, type: body.type, enabled: body.enabled !== false,
    projects: body.projects || 'all', createdAt: Date.now(),
  };
  if (s.type === 'stdio') {
    if (!String(body.command || '').trim()) throw new HttpError(400, 'informe o comando do servidor');
    Object.assign(s, { command: String(body.command).trim(), args: [].concat(body.args || []).map(String), env: mergeSecretMap(body.env) });
  } else {
    if (!/^https?:\/\//i.test(String(body.url || ''))) throw new HttpError(400, 'informe a URL do servidor (http:// ou https://)');
    Object.assign(s, { url: secrets.encrypt(String(body.url).trim()), headers: mergeSecretMap(body.headers) });
  }
  o.state.mcpServers.push(s);
  return s;
}

// Plugins só vêm de repositório https (o conector os executa nos PCs): sem espaços e sem opções de git no lugar da URL.
const PLUGIN_REPO = /^https:\/\/(github\.com|gitlab\.com|codeberg\.org)\/[\w.-]+\/[\w.-]+?(\.git)?\/?$/i;

function pluginsApi(res, o, id, method, body) {
  const list = o.state.plugins;
  if (!id && method === 'GET') return send(res, 200, list);
  const p = id ? list.find((x) => x.id === id) : null;
  if (id && !p) return send(res, 404, { error: 'plugin não encontrado' });
  if (p && method === 'DELETE') {
    list.splice(list.indexOf(p), 1);
    o.save();
    return send(res, 200, { ok: true });
  }
  if (!(method === 'POST' && !id) && !(method === 'PATCH' && p)) return send(res, 405, { error: 'método não permitido' });
  const repo = String(body.repo ?? p?.repo ?? '').trim();
  if (!PLUGIN_REPO.test(repo)) throw new HttpError(400, 'repositório: use a URL https do GitHub, GitLab ou Codeberg (https://github.com/dono/repo)');
  const ref = String(body.ref ?? p?.ref ?? '').trim();
  if (ref && !/^\w[\w./-]{0,80}$/.test(ref)) throw new HttpError(400, 'versão (branch ou tag) inválida');
  const name = String(body.name ?? p?.name ?? '').trim().slice(0, 40) || repo.split('/').filter(Boolean).pop().replace(/\.git$/, '');
  if (body.projects !== undefined && body.projects !== 'all' &&
    !(Array.isArray(body.projects) && body.projects.every((pid) => o.state.projects.some((q) => q.id === pid)))) {
    throw new HttpError(400, 'lista de mesas inválida');
  }
  if (list.some((x) => x !== p && x.repo.toLowerCase() === repo.toLowerCase() && (x.ref || '') === ref)) throw new HttpError(400, 'esse plugin já está na lista');
  const target = p || { id: 'p' + token(6), createdAt: Date.now() };
  Object.assign(target, {
    name, repo, ref,
    enabled: body.enabled === undefined ? target.enabled !== false : !!body.enabled,
    projects: body.projects ?? target.projects ?? 'all',
  });
  if (!p) list.push(target);
  o.save();
  return send(res, p ? 200 : 201, target);
}

async function mcpApi(req, res, o, id, action, method, body) {
  if (!id && method === 'GET') return send(res, 200, o.mcpPublic());
  if (!id && method === 'POST') {
    mcpCreate(o, body);
    o.save();
    return send(res, 201, { ok: true });
  }
  const s = o.state.mcpServers.find((x) => x.id === id);
  if (!s) return send(res, 404, { error: 'servidor não encontrado' });

  if (action === 'test' && method === 'POST') {
    // liga o servidor no PC escolhido e lista as ferramentas (sem gastar uso do plano)
    const result = await o.connectors.rpc(o.needEnv(req), 'mcp-test', { name: s.name, config: o.mcpConfig(s) }, 60000);
    s.lastTest = { status: result.status, error: result.error || null, tools: result.tools.length, at: Date.now() };
    o.save();
    // o que de fato foi enviado (só os nomes): ajuda a ver um token que não chegou
    const cfg = o.mcpConfig(s);
    const sent = Object.entries(cfg.headers || cfg.env || {}).filter(([, v]) => v).map(([k]) => k);
    return send(res, 200, { ...result, sent, lost: o.mcpLost(s) });
  }
  if (method === 'PATCH') {
    mcpValidate(o, body, s);
    if (body.name !== undefined) s.name = body.name;
    if (body.type !== undefined) s.type = body.type;
    if (body.enabled !== undefined) s.enabled = !!body.enabled;
    if (body.projects !== undefined) s.projects = body.projects;
    if (s.type === 'stdio') {
      if (body.command !== undefined) s.command = String(body.command).trim();
      if (body.args !== undefined) s.args = [].concat(body.args).map(String);
      if (body.env !== undefined) s.env = mergeSecretMap(body.env, s.env);
      delete s.url;
      delete s.headers;
    } else {
      if (body.url !== undefined && !isMask(body.url)) {
        if (!/^https?:\/\//i.test(String(body.url))) throw new HttpError(400, 'URL inválida');
        s.url = secrets.encrypt(String(body.url).trim());
      }
      if (body.headers !== undefined) s.headers = mergeSecretMap(body.headers, s.headers);
      delete s.command;
      delete s.args;
      delete s.env;
    }
    delete s.lastTest;
    o.save();
    return send(res, 200, { ok: true });
  }
  if (method === 'DELETE') {
    o.state.mcpServers = o.state.mcpServers.filter((x) => x !== s);
    o.save();
    return send(res, 204, {});
  }
  send(res, 405, { error: 'método não permitido' });
}

async function officeApi(req, res, url, o, user) {
  const [, , resource, id, action] = url.pathname.split('/');
  const method = req.method;
  const { state, live, chats, sessions, connectors } = o;

  if (resource === 'state' && method === 'GET') return send(res, 200, o.snapshot());

  // imagens da conversa (só do escritório da conta logada)
  if (resource === 'files' && method === 'GET') {
    const file = o.uploadPath(id);
    if (!file) return send(res, 404, { error: 'não encontrado' });
    const type = Object.entries(IMAGE_TYPES).find(([, ext]) => file.endsWith(ext))?.[0] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=31536000, immutable' });
    return fs.createReadStream(file).pipe(res);
  }
  if (resource === 'events' && method === 'GET') return o.attachBrowser(req, res);

  if (resource === 'export' && method === 'GET') {
    const bundle = { app: 'techtie-hub', version: 2, exportedAt: new Date().toISOString(), state, chats: chats.exportAll(), sessions: sessions.exportAll() };
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="techtie-hub-${new Date().toISOString().slice(0, 10)}.json"`,
    });
    return res.end(JSON.stringify(bundle));
  }

  const body = method === 'GET' || method === 'DELETE' ? {} : await readBody(req);

  // ---------- PCs da conta ----------
  if (resource === 'pairing' && method === 'POST') return send(res, 201, { ...auth.createPairing(o.id), hub: publicUrl(req) });
  if (resource === 'connector-download' && method === 'GET') {
    // pacote pronto para Windows, já ligado a esta conta (código de 24 h, uso único)
    const { code } = auth.createPairing(o.id, 24 * 60);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="techtie-conector.zip"',
      'Cache-Control': 'no-store',
    });
    return res.end(connectorPackage(publicUrl(req), code));
  }
  if (resource === 'connectors' && method === 'GET') return send(res, 200, auth.listConnectors(o.id));
  if (resource === 'connectors' && method === 'DELETE') {
    const removed = auth.revokeConnector(o.id, id);
    connectors.byEnv.get(removed.envId)?.res.end(); // derruba a conexão; o conector não volta sem parear de novo
    return send(res, 204, {});
  }

  if (resource === 'pick-folder' && method === 'POST') {
    return send(res, 200, await connectors.rpc(o.needEnv(req), 'pick-folder', {}, 10 * 60 * 1000));
  }

  if (resource === 'environment' && method === 'PATCH') {
    const envId = o.needEnv(req);
    const name = String(body.name || '').trim().slice(0, 40);
    if (!name) return send(res, 400, { error: 'nome vazio' });
    await connectors.rpc(envId, 'rename', { name });
    connectors.rename(envId, name);
    state.environments[envId] = { name, lastSeen: Date.now() };
    o.save();
    return send(res, 200, { ok: true });
  }

  if (resource === 'import' && method === 'POST') {
    if (body.app !== 'techtie-hub' || !body.state?.projects) return send(res, 400, { error: 'arquivo não é uma exportação do Techtie Hub' });
    if (Object.keys(live).length) return send(res, 409, { error: 'pare os agentes antes de importar' });
    // pastas e PCs já configurados aqui continuam valendo
    const known = Object.fromEntries(state.projects.map((p) => [p.id, p.folders]));
    const envs = state.environments;
    chats.importAll(body.chats);
    sessions.importAll(body.sessions);
    fs.writeFileSync(o.file, JSON.stringify(body.state));
    o.state = o.load();
    o.state.environments = { ...envs, ...o.state.environments };
    for (const p of o.state.projects) p.folders = { ...known[p.id], ...p.folders };
    o.addLog(null, null, 'Escritório importado de um backup');
    o.save();
    return send(res, 200, { ok: true });
  }

  // ---------- Mesa: conversa, memória, git, pasta ----------
  if (resource === 'projects' && ['chat', 'answer', 'stop', 'reset', 'memory', 'git', 'open', 'share', 'report'].includes(action)) {
    const project = state.projects.find((p) => p.id === id);
    if (!project) return send(res, 404, { error: 'não encontrado' });
    const chat = chats.get(id);
    const agent = state.agents.find((a) => a.id === project.agentId);
    // modelo e esforço do agente da mesa (vazio = padrão do Claude Code do PC)
    const brief = (envId) => briefFor(o, project, folderFor(project, envId));

    if (action === 'chat' && method === 'GET') return send(res, 200, chat);
    if (action === 'memory' && method === 'GET') {
      return send(res, 200, { memory: chat.memory || '', memoryAt: chat.memoryAt || null, lastCommit: chat.lastCommit || null });
    }
    if (action === 'memory' && method === 'PUT') {
      chats.setMemory(id, body.memory);
      return send(res, 200, { ok: true });
    }
    if (action === 'git' && method === 'GET') {
      const envId = o.envFor(req);
      if (!envId || !project.folders[envId]) return send(res, 200, { git: false });
      return send(res, 200, await connectors.rpc(envId, 'git', { folder: project.folders[envId], last: chat.lastCommit }));
    }
    if (method !== 'POST') return send(res, 405, { error: 'método não permitido' });

    // pedidos em andamento vão para o PC onde estão rodando, venha de onde vier a resposta
    if (action === 'answer') {
      if (!live[id]) return send(res, 409, { error: 'nada rodando nesta mesa' });
      return send(res, 200, await connectors.rpc(live[id].envId, 'answer', { projectId: id, ...body }));
    }
    // Parar sempre destrava a mesa: se o PC não responde ou já tinha terminado, limpa no hub
    if (action === 'stop') {
      if (!live[id]) return send(res, 200, { ok: true });
      const name = o.envName(live[id].envId);
      let r = null;
      try {
        r = await connectors.rpc(live[id].envId, 'stop', { projectId: id }, 15000);
      } catch {}
      if (!r) o.forceStop(id, `Parado. O PC "${name}" não respondia; a mesa foi liberada.`);
      // wasRunning !== true: já tinha terminado lá (ou conector antigo, que não informa) — se ainda
      // estivesse rodando, o próprio PC avisaria o fim logo depois de abortar
      else if (r.wasRunning !== true) o.forceStop(id, 'Parado. A tarefa já tinha terminado no PC; a mesa foi liberada.');
      return send(res, 200, { ok: true });
    }

    // o PC escolhido no navegador, se a mesa tiver pasta nele; senão, outro PC conectado que tenha
    // (ex.: pelo celular, usando o PC do escritório)
    const envId = envForDesk(o, project, o.envFor(req)) || o.needEnv(req);
    if (action === 'open') return send(res, 200, await connectors.rpc(envId, 'open', { folder: project.folders[envId], app: body.app }));

    // 🏢 manda a memória desta mesa para a memória do escritório
    if (action === 'share') {
      if (!chat.memory?.trim()) return send(res, 400, { error: 'a memória desta mesa está vazia: atualize-a primeiro (🧠 Memória → Atualizar com a conversa)' });
      state.officeMemory.projects[id] = { text: chat.memory, at: Date.now(), agent: agent?.name || null };
      o.addLog(agent?.id || null, id, 'Memória enviada para o escritório');
      o.save();
      return send(res, 200, { ok: true });
    }

    if (action === 'chat') {
      if (live[id]) return send(res, 409, { error: 'o agente ainda está trabalhando nesta mesa' });
      if (!folderFor(project, envId)) return send(res, 400, { error: `defina a pasta desta mesa no PC "${o.envName(envId)}" em ⚙ Mesa` });
      // imagens coladas/anexadas: [{ mediaType, data (base64) }] — limites da API do Claude
      const images = [].concat(body.images || []);
      if (images.length > MAX_IMAGES) return send(res, 400, { error: `no máximo ${MAX_IMAGES} imagens por pedido` });
      for (const img of images) {
        if (!IMAGE_TYPES[img?.mediaType] || typeof img.data !== 'string') return send(res, 400, { error: 'formato de imagem não suportado (use PNG, JPEG, GIF ou WebP)' });
        if (Buffer.byteLength(img.data, 'base64') > 5 * 1024 * 1024) return send(res, 400, { error: 'imagem grande demais (máximo 5 MB cada)' });
      }
      const text = String(body.message || '').trim() || (images.length ? 'Veja a imagem anexada.' : '');
      if (!text) return send(res, 400, { error: 'mensagem vazia' });
      // guardadas no escritório para aparecerem no histórico da conversa
      const imageRefs = images.map((img) => o.saveUpload(Buffer.from(img.data, 'base64'), IMAGE_TYPES[img.mediaType]));
      await startRun(o, project, envId, text, { images, imageRefs });
      return send(res, 200, { ok: true });
    }

    // 📋 relatório do dia: o agente resume o que aconteceu hoje nesta mesa para a secretária
    if (action === 'report') {
      const today = o.day();
      const entries = chat.entries.filter((e) => o.day(e.t) === today);
      if (!entries.length) return send(res, 400, { error: 'nada registrado hoje nesta mesa' });
      const { text } = await connectors.rpc(envId, 'report', { project: brief(envId), entries }, 5 * 60 * 1000);
      (state.reports[today] ??= {})[id] = { text, at: Date.now(), agent: agent?.name || null };
      chats.push(id, 'system', '📋 Relatório do dia enviado para a secretária.');
      o.addLog(agent?.id || null, id, 'Relatório do dia enviado');
      o.save();
      return send(res, 200, { text });
    }

    if (live[id]) return send(res, 409, { error: 'espere o agente terminar' });
    // memória e nova conversa: o resumo é feito pelo Claude do PC escolhido
    const refresh = async () => {
      const m = await connectors.rpc(envId, 'memory', { project: brief(envId), chat }, 5 * 60 * 1000);
      chats.update(id, m);
      return m.memory;
    };
    if (action === 'memory') return send(res, 200, { memory: await refresh() });
    // reset: guarda o que importa na memória e começa uma sessão limpa
    await refresh().catch(() => {});
    const oldSession = chats.reset(id);
    if (oldSession) await sessions.delete({ sessionId: oldSession });
    return send(res, 200, { ok: true });
  }

  // ---------- Memória do escritório ----------
  if (resource === 'office-memory') {
    const mem = state.officeMemory;
    if (!id && method === 'PUT') mem.general = String(body.general || '').slice(0, 50000);
    else if (id && method === 'PUT') {
      if (!state.projects.some((p) => p.id === id)) return send(res, 404, { error: 'mesa não encontrada' });
      mem.projects[id] = { ...mem.projects[id], text: String(body.text || '').slice(0, 20000), at: Date.now() };
    } else if (id && method === 'DELETE') delete mem.projects[id];
    else return send(res, 405, { error: 'método não permitido' });
    o.save();
    return send(res, 200, { ok: true });
  }

  // ---------- Ditado por voz transcrito aqui (para navegadores sem o serviço de voz, como o Brave) ----------
  // O navegador manda um trecho de áudio em base64; o hub repassa à OpenAI e devolve só o texto. Nada do áudio é guardado.
  // A chave é a variável do escritório OPENAI_API_KEY (criptografada) ou a variável de ambiente do servidor.
  if (resource === 'transcribe' && method === 'POST') {
    const key = o.varsFor(null).OPENAI_API_KEY || process.env.OPENAI_API_KEY;
    if (!key) return send(res, 400, { error: 'nokey' });
    const bytes = Buffer.from(String(body.audio || ''), 'base64');
    if (bytes.length < 1000) return send(res, 200, { text: '' }); // curto demais para ter fala
    if (bytes.length > 20e6) return send(res, 413, { error: 'áudio grande demais' });
    const ext = /mp4|aac/.test(body.mime) ? 'mp4' : /ogg/.test(body.mime) ? 'ogg' : 'webm';
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: String(body.mime || 'audio/webm').split(';')[0] }), `fala.${ext}`);
    form.append('model', 'gpt-4o-mini-transcribe');
    form.append('language', 'pt');
    form.append('response_format', 'json');
    try {
      const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(60000),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return send(res, 502, { error: `OpenAI: ${j.error?.message || r.status}`.replace(/sk-[\w*.-]+/g, 'sk-…').slice(0, 200) });
      return send(res, 200, { text: String(j.text || '').trim() });
    } catch (e) {
      return send(res, 502, { error: 'não consegui falar com a OpenAI: ' + e.message });
    }
  }

  // ---------- Voz de IA: texto vira áudio (OpenAI), para ouvir as respostas em vez do robô do navegador ----------
  // GET /api/speak?text=&voice=&fast=: o MP3 sai em streaming, conforme a OpenAI gera, e o <audio> do navegador já começa a tocar.
  // Se o navegador fechar a conexão (parou a fala), a geração na OpenAI é cancelada. Nada é guardado. Mesma chave do ditado.
  if (resource === 'speak' && method === 'GET') {
    const key = o.varsFor(null).OPENAI_API_KEY || process.env.OPENAI_API_KEY;
    if (!key) return send(res, 400, { error: 'nokey' });
    const q = url.searchParams;
    const text = String(q.get('text') || '').trim().slice(0, 4000);
    if (!text) return send(res, 400, { error: 'texto vazio' });
    const voice = ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer'].includes(q.get('voice')) ? q.get('voice') : 'coral';
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    // gpt-4o-mini-tts: voz expressiva, aceita instrução de sotaque. tts-1: mais rápido ("fast=1"). Um cai para o outro se o projeto não tiver acesso
    const ask = (model) => fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, voice, response_format: 'mp3', input: text,
        ...(model === 'gpt-4o-mini-tts' ? { instructions: 'Fale em português do Brasil, com sotaque brasileiro natural, tom simpático e ritmo de conversa.' } : {}),
      }),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(60000)]),
    });
    const order = q.get('fast') === '1' ? ['tts-1', 'gpt-4o-mini-tts'] : ['gpt-4o-mini-tts', 'tts-1'];
    try {
      let r = await ask(order[0]);
      if (r.status === 403 || r.status === 404) r = await ask(order[1]);
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        return send(res, 502, { error: `OpenAI: ${j.error?.message || r.status}`.replace(/sk-[\w*.-]+/g, 'sk-…').slice(0, 200) });
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      for await (const chunk of r.body) if (!res.write(chunk)) await new Promise((ok) => res.once('drain', ok));
      return res.end();
    } catch (e) {
      if (abort.signal.aborted) return; // o navegador parou a fala
      if (res.headersSent) return res.end();
      return send(res, 502, { error: 'não consegui falar com a OpenAI: ' + e.message });
    }
  }

  // ---------- Cofre de notas (vault.js) ----------
  if (resource === 'vault') {
    if (method === 'GET' && !id) return send(res, 200, { notes: o.vault.all() });
    if (method === 'PUT') {
      // id "new" cria; senão edita (notas virtuais gravam na memória de origem)
      const r = o.vault.write({ id: id === 'new' ? null : id, title: body.title, folder: body.folder, body: body.body, by: 'você' });
      return send(res, r.error ? 400 : 200, r);
    }
    if (method === 'DELETE' && id) return send(res, o.vault.remove(id) ? 200 : 404, { ok: true });
    return send(res, 405, { error: 'método não permitido' });
  }

  // luz do escritório: { on }. Cada clique registra `at`: o navegador só acende sozinho ao escurecer se foi apagada antes do anoitecer
  if (resource === 'lights' && method === 'POST') {
    state.lights = { on: body.on === true, at: Date.now() };
    o.addLog(null, null, state.lights.on ? '💡 Luz do escritório acesa' : '🌙 Luz do escritório apagada');
    o.save();
    return send(res, 200, state.lights);
  }

  // ---------- Servidores MCP do escritório ----------
  if (resource === 'mcp') return mcpApi(req, res, o, id, action, method, body);
  if (resource === 'plugins') return pluginsApi(res, o, id, method, body);
  if (resource === 'vars') return varsApi(res, o, id, method, body);
  if (resource === 'mcp-scan' && method === 'POST') {
    // procura no PC escolhido os MCPs que o Claude Code de lá já conhece
    const envId = o.needEnv(req);
    const folders = state.projects.map((p) => p.folders?.[envId]).filter(Boolean);
    const items = await connectors.rpc(envId, 'mcp-scan', { folders }, 30000);
    const scanId = token(8);
    mcpScans.set(scanId, { officeId: o.id, items, exp: Date.now() + 10 * 60000 });
    const names = new Set(state.mcpServers.map((s) => s.name));
    return send(res, 200, {
      scanId,
      items: items.map((it, i) => ({
        i, name: it.name, source: it.source, type: it.config.command ? 'stdio' : it.config.type || 'http',
        target: it.config.command ? [it.config.command, ...(it.config.args || [])].join(' ') : mask(it.config.url),
        exists: names.has(it.name),
      })),
    });
  }
  if (resource === 'mcp-import' && method === 'POST') {
    const scan = mcpScans.get(body.scanId);
    if (!scan || scan.officeId !== o.id || scan.exp < Date.now()) return send(res, 400, { error: 'busca expirada; procure de novo' });
    const created = [];
    for (const i of [].concat(body.picks || [])) {
      const it = scan.items[i];
      if (!it) continue;
      let name = String(it.name).replace(/[^\w-]/g, '_').slice(0, 40);
      while (state.mcpServers.some((s) => s.name === name)) name += '_2';
      const c = it.config;
      created.push(mcpCreate(o, {
        name, type: c.command ? 'stdio' : c.type === 'sse' ? 'sse' : 'http',
        url: c.url, command: c.command, args: c.args, headers: c.headers, env: c.env, projects: 'all',
      }));
    }
    o.save();
    return send(res, 201, { created: created.length });
  }

  if (FIELDS[resource]) {
    const list = state[resource];
    const fields = FIELDS[resource];

    // A pasta vale só para o PC escolhido: o conector confere se existe e qual o repositório.
    let folderEnv = null, folderRemote = null;
    if (resource === 'projects' && typeof body.folder === 'string') {
      folderEnv = o.needEnv(req);
      if (body.folder.trim()) {
        const info = await connectors.rpc(folderEnv, 'folder-info', { folder: body.folder });
        if (!info.exists) return send(res, 400, { error: `a pasta "${info.folder || body.folder}" não existe no PC "${o.envName(folderEnv)}"` });
        body.folder = info.folder;
        folderRemote = info.remote;
        const current = id && list.find((x) => x.id === id);
        if (current?.repo && folderRemote && !git.sameRepo(current.repo, folderRemote) && !body.forceFolder) {
          return send(res, 409, {
            code: 'repo_mismatch',
            error: `Essa pasta é de outro repositório (${folderRemote}). A mesa "${current.name}" trabalha em ${current.repo}.`,
          });
        }
      } else body.folder = null;
    }
    const applyFolder = (item) => {
      if (!folderEnv) return;
      item.folders ??= {};
      if (body.folder) item.folders[folderEnv] = body.folder;
      else delete item.folders[folderEnv];
      if (folderRemote && (!item.repo || body.forceFolder)) item.repo = folderRemote;
    };
    if (body.roomId !== undefined && !state.rooms.some((r) => r.id === body.roomId)) {
      return send(res, 400, { error: 'sala não encontrada' });
    }
    if (body.cols !== undefined) body.cols = Math.max(2, Math.min(8, parseInt(body.cols, 10) || 4));
    if (body.floor !== undefined && !FLOORS.includes(body.floor)) body.floor = 'madeira';
    // modelo/esforço do agente: '' = padrão do Claude Code do PC
    if (body.model !== undefined && !['', 'opus', 'sonnet', 'haiku'].includes(body.model)) body.model = '';
    // modo de permissão da mesa: '' = perguntar sempre
    if (body.permissionMode !== undefined && !PERMISSION_MODES.includes(body.permissionMode)) body.permissionMode = '';
    // papel da mesa: '' = projeto; 'secretaria' = recebe a memória do escritório e delega para as outras
    if (body.role !== undefined && !['', 'secretaria'].includes(body.role)) body.role = '';
    if (body.effort !== undefined && !['', 'low', 'medium', 'high', 'xhigh', 'max'].includes(body.effort)) body.effort = '';
    // aparência do agente: '' = automático (cabelo) / nenhum (acessório)
    if (body.hairStyle !== undefined && !['', 'curto', 'longo', 'coque'].includes(body.hairStyle)) body.hairStyle = '';
    if (body.accessory !== undefined && !['', 'oculos', 'fone', 'bone'].includes(body.accessory)) body.accessory = '';
    // em casa: o agente saiu pela porta (luz apagada) e some do escritório até ser chamado de volta
    if (body.home !== undefined) body.home = body.home === true;
    // roupa e cores extras do personagem 3D: '' = automático (o front completa a partir do id do agente)
    if (body.outfit !== undefined && !['', 'moletom', 'blazer', 'cardigan', 'bomber', 'colete'].includes(body.outfit)) body.outfit = '';
    for (const k of ['second', 'pants', 'shoe']) if (body[k] !== undefined && !/^#[0-9a-f]{6}$/i.test(body[k])) body[k] = '';
    if (body.slots !== undefined) {
      // posição de cada mesa na grade da sala: { idDoProjeto: { c: coluna, r: fileira } }
      const ids = new Set(state.projects.map((p) => p.id));
      const out = {}, taken = new Set();
      for (const [id, v] of Object.entries(body.slots && typeof body.slots === 'object' ? body.slots : {})) {
        if (!ids.has(id) || !Number.isInteger(v?.c) || !Number.isInteger(v?.r)) continue;
        if (v.c < 0 || v.c > 7 || v.r < 0 || v.r > 49 || taken.has(v.c + ',' + v.r)) continue;
        taken.add(v.c + ',' + v.r);
        out[id] = { c: v.c, r: v.r };
      }
      body.slots = out;
    }
    // tipo da sala: '' = escritório com mesas; 'servidor' = racks do monitor de VPS
    if (body.kind !== undefined && !['', 'servidor'].includes(body.kind)) body.kind = '';
    if (body.wall !== undefined && !WALLS.includes(body.wall)) body.wall = 'cinza';
    if (body.decor !== undefined) {
      // posições em tiles; itens inválidos são descartados em vez de recusar a lista toda
      body.decor = (Array.isArray(body.decor) ? body.decor : []).slice(0, MAX_DECOR)
        .filter((d) => d && DECOR.includes(d.type) && Number.isFinite(d.x) && Number.isFinite(d.y))
        .map((d) => ({ type: d.type, x: Math.max(0, Math.min(80, Math.round(d.x))), y: Math.max(0, Math.min(80, Math.round(d.y))) }));
    }
    if (body.areas !== undefined) {
      // sempre sobra ao menos uma área, para os agentes ociosos terem para onde ir
      body.areas = AREAS.filter((a) => [].concat(body.areas).includes(a));
      if (!body.areas.length) body.areas = ['copa'];
    }

    if (method === 'POST' && !id) {
      if (!body.name) return send(res, 400, { error: 'nome é obrigatório' });
      const item = { id: newId(resource[0]), ...pick(body, fields) };
      if (resource === 'agents') item.status ??= 'ocioso';
      if (resource === 'rooms') {
        item.cols ??= 4;
        item.floor ??= 'carpete';
        item.wall ??= 'cinza';
        item.decor ??= [];
        item.areas ??= [...AREAS];
      }
      if (resource === 'projects') {
        item.roomId ??= state.rooms[0].id;
        item.agentId = null;
        item.folders = {};
        applyFolder(item);
        list.push(item);
        assign(o, item, body.agentId);
      } else {
        list.push(item);
      }
      const what = { agents: `${item.name} foi contratado(a)`, projects: `Nova mesa: ${item.name}`, rooms: `Nova sala: ${item.name}` };
      o.addLog(resource === 'agents' ? item.id : null, resource === 'projects' ? item.id : null, what[resource]);
      o.save();
      return send(res, 201, item);
    }

    const item = list.find((x) => x.id === id);
    if (!item) return send(res, 404, { error: 'não encontrado' });

    if (method === 'PATCH') {
      const changes = pick(body, fields);
      if (changes.status && !STATUSES.includes(changes.status)) return send(res, 400, { error: 'status inválido' });
      if (resource === 'projects' && 'agentId' in changes) {
        assign(o, item, changes.agentId);
        delete changes.agentId;
      }
      if (resource === 'agents' && 'home' in changes && !!changes.home !== !!item.home) o.addLog(item.id, null, changes.home ? '🏠 Foi para casa' : '🚪 Voltou ao escritório');
      Object.assign(item, changes);
      // mudou o modo com um pedido rodando: vale na hora (libera o que estiver esperando)
      if (resource === 'projects' && 'permissionMode' in changes && live[item.id]) {
        connectors.rpc(live[item.id].envId, 'set-mode', { projectId: item.id, mode: item.permissionMode }).catch(() => {});
      }
      applyFolder(item);
      o.save();
      return send(res, 200, item);
    }

    if (method === 'DELETE') {
      if (resource === 'rooms') {
        if (state.rooms.length === 1) return send(res, 400, { error: 'o escritório precisa de pelo menos uma sala' });
        // as mesas da sala removida vão para a primeira sala que sobrar
        const target = state.rooms.find((r) => r !== item);
        for (const p of state.projects) if (p.roomId === item.id) p.roomId = target.id;
      }
      if (resource === 'projects' && live[item.id]) connectors.rpc(live[item.id].envId, 'stop', { projectId: item.id }).catch(() => {});
      state[resource] = list.filter((x) => x !== item);
      if (resource === 'projects') {
        delete state.queue[item.id];
        delete state.officeMemory.projects[item.id];
      }
      if (resource === 'agents') for (const p of state.projects) if (p.agentId === item.id) p.agentId = null;
      o.save();
      return send(res, 204, {});
    }
  }

  send(res, 404, { error: 'rota desconhecida' });
}

// /api/community/{events|summary|general|dm/:id|read/:chat}
async function communityApi(req, res, url, user) {
  const [, , , part, id] = url.pathname.split('/');
  const method = req.method;
  if (part === 'events' && method === 'GET') return community.attach(user.id, req, res);
  if (part === 'summary' && method === 'GET') return send(res, 200, community.summary(user));
  if (part === 'voice') {
    // sala de voz da equipe: entrar, sair e repassar a sinalização WebRTC (o áudio não passa por aqui)
    if (!id && method === 'GET') return send(res, 200, { members: community.voiceMembers(user) });
    if (method !== 'POST') return send(res, 404, { error: 'rota desconhecida' });
    try {
      if (id === 'join') return send(res, 200, { members: community.voiceJoin(user) });
      if (id === 'leave') { community.voiceLeave(user); return send(res, 200, { ok: true }); }
      if (id === 'signal') {
        const body = await readBody(req, 40e3);
        community.voiceSignal(user, String(body.to || ''), body.data);
        return send(res, 200, { ok: true });
      }
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
    return send(res, 404, { error: 'rota desconhecida' });
  }
  const chat = part === 'general' ? 'general' : part === 'dm' ? id : null;
  if (!chat) return send(res, 404, { error: 'rota desconhecida' });
  if (method === 'GET') {
    if (chat !== 'general' && !community.sameTeam(user, chat)) return send(res, 404, { error: 'pessoa não encontrada' });
    return send(res, 200, community.history(user, chat, Number(url.searchParams.get('before')) || 0));
  }
  if (method === 'POST') {
    const body = await readBody(req, 20e3);
    try {
      return send(res, 201, chat === 'general' ? community.sendGeneral(user, body.text) : community.sendDirect(user, chat, body.text));
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  if (method === 'PUT') { // marca a conversa como lida
    community.markRead(user.id, chat);
    community.save();
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'rota desconhecida' });
}

// ---------- Equipe e tarefas ----------
const TEAM_TOOLS = ['team', 'team-send', 'tasks', 'task', 'task-update', 'task-delegate'];
const normName = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

// Acha um colega de equipe pelo nome (ou e-mail). Erro se não achar ou se houver mais de um.
function findMate(user, q) {
  const k = normName(q);
  const mates = auth.teamMembers(user).filter((u) => u.id !== user.id);
  if (!k) throw new HttpError(400, 'informe a pessoa');
  for (const test of [(n) => n === k, (n) => n.startsWith(k), (n) => n.includes(k)]) {
    const hits = mates.filter((u) => [u.name, u.email].map(normName).some(test));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new HttpError(400, `mais de uma pessoa combina com "${q}": ${hits.map((h) => h.name).join(', ')}`);
  }
  throw new HttpError(404, `ninguém da equipe chamado "${q}". Equipe: ${mates.map((m) => m.name).join(', ') || '(só você)'}`);
}

// Parte do prompt da secretária: equipe, ferramentas novas e tarefas abertas do dono.
function teamContext(o) {
  const owner = auth.db.users.find((u) => u.offices.includes(o.id));
  if (!owner) return '';
  const mates = auth.teamMembers(owner).filter((u) => u.id !== owner.id).map((u) => u.name);
  const open = tasks.visible(owner).filter((t) => t.status !== 'done').slice(0, 30).map((t) => {
    const v = taskView(t, owner);
    return `- [${v.id}] ${v.titulo} · ${v.status} · prioridade ${v.prioridade}${v.prazo ? ` · prazo ${v.prazo}` : ''}` +
      `${v.minha ? '' : ` · de ${v.criadaPor}`}${v.participantes.length ? ` · com ${v.participantes.join(', ')}` : ''}${v.delegadaPara ? ` · na mesa ${v.delegadaPara}` : ''}`;
  });
  return '\n\n' + [
    '## Equipe e tarefas',
    `Equipe de ${owner.name}: ${mates.join(', ') || '(só ele/ela)'}. Cada pessoa tem o próprio escritório; você pode mandar uma demanda para a secretária de um colega com enviar_para_pessoa ` +
    '(ela chega como demanda da sua secretária; só use quando o usuário pedir). Tarefas ficam no módulo de Tarefas do hub: use listar_tarefas, criar_tarefa, ' +
    'atualizar_tarefa (inclusive compartilhar com colegas) e delegar_tarefa (passa para um agente do escritório).',
    '### Tarefas abertas', open.join('\n') || '(nenhuma)',
  ].join('\n\n');
}

// A tarefa como a secretária enxerga.
const taskView = (t, user) => ({
  id: t.id, titulo: t.title, descricao: t.description, status: t.status, prioridade: t.priority, prazo: t.due, bitrix: t.bitrix || undefined,
  criadaPor: t.byName, minha: t.by === user.id,
  participantes: t.people.map((id) => auth.findUser(id)?.name).filter(Boolean),
  delegadaPara: t.delegations.at(-1)?.desk || undefined,
});

// Passa a tarefa para uma mesa do escritório (do usuário) e anota na tarefa.
async function delegateTask(o, user, task, deskKey) {
  const found = o.findDesk(deskKey);
  const project = found.project || o.state.projects.find((p) => p.id === deskKey);
  if (!project) throw new HttpError(404, found.error);
  const r = await delegate(o, project, briefOf(task), { from: `${user.name} (tarefa)` });
  tasks.noteDelegation(user, task, project.name);
  return { mesa: project.name, agente: o.agentOf(project.id)?.name || null, ...r };
}

async function secretaryTeamTool(o, user, sub, body) {
  if (sub === 'team') {
    return auth.teamMembers(user).filter((u) => u.id !== user.id).map((u) => ({
      nome: u.name, secretaria: getOffice(u.offices[0]).state.projects.some((p) => p.role === 'secretaria'),
    }));
  }
  if (sub === 'team-send') {
    // demanda para a secretária de outra pessoa da equipe (cai na mesa dela e segue o fluxo normal)
    const mate = findMate(user, body.pessoa);
    const pedido = String(body.pedido || '').trim();
    if (!pedido) throw new HttpError(400, 'o pedido está vazio');
    const other = getOffice(mate.offices[0]);
    const sec = other.state.projects.find((p) => p.role === 'secretaria');
    if (!sec) throw new HttpError(404, `${mate.name} ainda não tem uma secretária no escritório`);
    const r = await delegate(other, sec, pedido, { from: `secretária de ${user.name}` });
    return { para: mate.name, ...r };
  }
  if (sub === 'tasks') return tasks.visible(user).filter((t) => !body.status || t.status === body.status).map((t) => taskView(t, user));
  if (sub === 'task') {
    const people = [].concat(body.com || []).map((n) => findMate(user, n).id);
    return taskView(tasks.create(user, { title: body.titulo, description: body.descricao, priority: body.prioridade, due: body.prazo, bitrix: body.bitrix, people }), user);
  }
  if (sub === 'task-update') {
    const t = tasks.get(user, body.id);
    const changes = { title: body.titulo, description: body.descricao, status: body.status, priority: body.prioridade, due: body.prazo, bitrix: body.bitrix };
    if (body.com) changes.people = [...new Set([...t.people, ...[].concat(body.com).map((n) => findMate(user, n).id)])];
    return taskView(tasks.update(user, body.id, Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined))), user);
  }
  if (sub === 'task-delegate') return delegateTask(o, user, tasks.get(user, body.id), body.mesa);
}

// Resumo (só leitura) do escritório de um colega: a dona do hub visita sem mexer em nada.
function officeSummary(o) {
  return {
    rooms: o.state.rooms.map((r) => ({ id: r.id, name: r.name })),
    desks: o.state.projects.map((p) => {
      const a = o.agentOf(p.id);
      return {
        name: p.name, description: p.description || '', roomId: p.roomId, secretaria: p.role === 'secretaria', ocupada: !!o.live[p.id],
        agent: a ? { name: a.name, role: a.role, status: a.status, message: a.message } : null, naFila: o.state.queue[p.id]?.length || 0,
      };
    }),
  };
}

async function teamApi(req, res, url, user) {
  const [, , , id, sub] = url.pathname.split('/');
  if (!id && req.method === 'GET') {
    return send(res, 200, auth.teamMembers(user).filter((u) => u.id !== user.id).map((u) => ({ id: u.id, name: u.name, isOwner: !!u.isOwner })));
  }
  if (sub === 'office' && req.method === 'GET') {
    if (!user.isOwner) return send(res, 403, { error: 'só a dona do hub visita os escritórios da equipe' });
    const mate = auth.findUser(id);
    if (!mate || mate.id === user.id || mate.teamId !== user.teamId) return send(res, 404, { error: 'pessoa não encontrada' });
    return send(res, 200, { name: mate.name, ...officeSummary(getOffice(mate.offices[0])) });
  }
  send(res, 404, { error: 'rota desconhecida' });
}

// /api/tasks[/:id[/delegate]]
async function tasksApi(req, res, url, user) {
  const [, , , id, sub] = url.pathname.split('/');
  const o = getOffice(user.offices[0]);
  try {
    if (!id && req.method === 'GET') {
      return send(res, 200, { tasks: tasks.visible(user), people: auth.teamMembers(user).filter((u) => u.id !== user.id).map((u) => ({ id: u.id, name: u.name })) });
    }
    if (!id && req.method === 'POST') return send(res, 201, tasks.create(user, await readBody(req, 50e3)));
    if (id && sub === 'delegate' && req.method === 'POST') {
      return send(res, 200, await delegateTask(o, user, tasks.get(user, id), (await readBody(req, 10e3)).mesa));
    }
    if (id && req.method === 'PATCH') return send(res, 200, tasks.update(user, id, await readBody(req, 50e3)));
    if (id && req.method === 'DELETE') {
      tasks.remove(user, id);
      return send(res, 204, {});
    }
  } catch (e) {
    return send(res, e instanceof HttpError ? e.code : 400, { error: e.message });
  }
  send(res, 404, { error: 'rota desconhecida' });
}

// POST /api/monitor/report — Authorization: Bearer <segredo>. Exige JSON e no máximo 16 KB.
async function monitorReport(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'use POST' });
  const ip = clientIp(req);
  try { auth.guard(ip, 'monitor'); } catch (e) { return send(res, 429, { error: e.message }); }
  const scope = monitor.scope(bearer(req)); // '*' = segredo geral; um nome = segredo próprio desse host
  if (scope === null) {
    auth.fail(ip, 'monitor');
    return send(res, 401, { error: 'não autorizado' });
  }
  if (!String(req.headers['content-type']).startsWith('application/json')) return send(res, 415, { error: 'use Content-Type: application/json' });
  try {
    const body = await readBody(req, 32e3); // o v2 com 60 serviços chega a ~9 KB e, no pior caso, a ~19 KB
    send(res, 200, { ok: true, host: monitor.ingest(body, scope).host });
  } catch (e) {
    send(res, e.code === 403 ? 403 : 400, { error: e.message });
  }
}

// /api/monitor — só a dona do hub: ver os servidores e gerar/revogar o segredo
async function monitorApi(req, res, sub, user, url) {
  if (!user.isOwner) return send(res, 403, { error: 'só a dona do hub vê o monitor de servidores' });
  if (!sub && req.method === 'GET') return send(res, 200, { configured: monitor.configured(), secrets: monitor.secrets(), hosts: monitor.view(), now: Date.now() });
  if (sub === 'secret' && req.method === 'POST') {
    const body = (await readBody(req, 2e3)) || {}; // { host } opcional: com host, o segredo vale só para esse servidor
    try { return send(res, 200, { secret: monitor.newSecret(body.host == null || body.host === '' ? null : body.host), host: body.host || null }); }
    catch (e) { return send(res, 400, { error: e.message }); }
  }
  if (sub === 'secret' && req.method === 'DELETE') { monitor.revoke(url.searchParams.get('host')); return send(res, 204, {}); }
  if (sub === 'alias' && req.method === 'POST') { // { host, alias }: alias vazio remove o apelido
    const body = (await readBody(req, 2e3)) || {};
    try { return send(res, 200, { ok: true, host: body.host, alias: monitor.setAlias(body.host, body.alias) }); }
    catch (e) { return send(res, 400, { error: e.message }); }
  }
  send(res, 404, { error: 'rota desconhecida' });
}

async function api(req, res, url) {
  const [, , resource, id, action] = url.pathname.split('/');

  if (resource === 'connector') return connectorApi(req, res, url, id, action);
  // a VPS envia o resumo com o segredo da integração (sem login); o corpo é pequeno e validado
  if (resource === 'monitor' && id === 'report') return monitorReport(req, res);

  // Só aceita JSON: impede que um site qualquer dispare a API com um <form>.
  if (req.method !== 'GET' && req.method !== 'DELETE' && !String(req.headers['content-type']).startsWith('application/json')) {
    return send(res, 415, { error: 'use Content-Type: application/json' });
  }

  if (resource === 'auth') return authApi(req, res, id, req.method === 'POST' ? await readBody(req, 100e3) : {});

  // hooks e report.js se identificam pelo token do conector do PC
  if (resource === 'hook' || resource === 'report') {
    const c = auth.connectorFor(bearer(req));
    const user = auth.userForSession(cookies(req)[COOKIE]);
    if (!c && !(resource === 'report' && user)) return send(res, 401, { error: 'não autorizado' });
    const o = getOffice(c ? c.officeId : user.offices[0]);
    const body = await readBody(req);
    return resource === 'hook' ? send(res, 200, o.handleHook(body, c.envId)) : report(o, body, res);
  }

  const user = auth.userForSession(cookies(req)[COOKIE]);
  if (!user) return send(res, 401, { error: 'faça login' });
  // chat da comunidade: único dado compartilhado entre contas (não passa pelo escritório)
  if (resource === 'community') return communityApi(req, res, url, user);
  if (resource === 'team') return teamApi(req, res, url, user);
  if (resource === 'tasks') return tasksApi(req, res, url, user);
  if (resource === 'monitor') return monitorApi(req, res, id, user, url);
  return officeApi(req, res, url, getOffice(user.offices[0]), user);
}

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml' };

function serveStatic(res, url) {
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, { error: 'proibido' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'não encontrado' });
    res.writeHead(200, { 'Content-Type': (MIME[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8' });
    res.end(data);
  });
}

http
  .createServer(async (req, res) => {
    // a interface tem botões de "Permitir": não pode ser embutida em outro site (clickjacking)
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "font-src https://fonts.gstatic.com",
      "img-src 'self' data:", "connect-src 'self'", "media-src 'self' blob:",
    ].join('; '));
    if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const url = new URL(req.url, `http://${req.headers.host}`);
    try {
      if (url.pathname.startsWith('/api/')) await api(req, res, url);
      else serveStatic(res, url);
    } catch (e) {
      if (!res.headersSent) send(res, e instanceof HttpError ? e.code : 400, { error: e.message, ...e.extra });
    }
  })
  .listen(PORT, HOST, () => {
    console.log(`Techtie Hub rodando em http://localhost:${PORT}`);
    if (!auth.hasUsers()) {
      console.log('Abra o endereço do hub e crie a sua conta.');
      if (auth.setupCode) console.log(`Código de instalação (pedido ao criar a primeira conta): ${auth.setupCode}`);
    }
    // modo local: o conector deste PC pertence ao dono (primeira conta)
    else startEmbedded(auth.db.users[0].offices[0]);
  });
