// Plugins do Claude Code configurados no hub. Rodam no CONECTOR: o repositório é clonado em
// ~/.techtie-hub/plugins/<id> e entregue ao SDK como plugin local (hooks, skills e comandos).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const DIR = path.join(os.homedir(), '.techtie-hub', 'plugins');
const REFRESH_MS = 6 * 3600 * 1000; // não busca novidades a cada pedido
const busy = new Map(); // id -> promessa em andamento (duas mesas pedindo ao mesmo tempo clonam uma vez só)

const git = (args, cwd) => new Promise((resolve, reject) => {
  execFile('git', args, {
    cwd, timeout: 120000, windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }, (err, out, errOut) => (err ? reject(new Error((errOut || err.message).trim().split('\n').pop())) : resolve(out.trim())));
});

async function prepare(p) {
  const dir = path.join(DIR, p.id);
  const manifest = path.join(dir, '.claude-plugin', 'plugin.json');
  const stamp = path.join(dir, '.hub-refresh');
  const key = `${p.repo}#${p.ref || ''}`;
  const known = fs.existsSync(path.join(dir, '.git')) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === key;
  try {
    if (!known) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(DIR, { recursive: true });
      await git(['clone', '--depth', '1', ...(p.ref ? ['--branch', p.ref] : []), '--', p.repo, dir]);
    } else if (Date.now() - fs.statSync(stamp).mtimeMs > REFRESH_MS) {
      await git(['pull', '--ff-only', '--depth', '1'], dir);
    } else return dir;
    fs.writeFileSync(stamp, key);
  } catch (e) {
    // sem rede, mas já baixado antes: segue com a cópia que existe
    if (!(known && fs.existsSync(manifest))) throw e;
    fs.utimesSync(stamp, new Date(), new Date());
  }
  if (!fs.existsSync(manifest)) throw new Error('o repositório não tem .claude-plugin/plugin.json');
  return dir;
}

// Devolve { plugins: [{type:'local', path}], errors: ['nome: motivo'] }. Falha de um plugin não derruba o pedido.
async function ensure(list) {
  const plugins = [], errors = [];
  await Promise.all((list || []).map(async (p, i) => {
    try {
      if (!busy.has(p.id)) busy.set(p.id, prepare(p).finally(() => busy.delete(p.id)));
      plugins[i] = { type: 'local', path: await busy.get(p.id) };
    } catch (e) {
      errors.push(`${p.name || p.id}: ${e.message}`);
    }
  }));
  return { plugins: plugins.filter(Boolean), errors };
}


module.exports = { ensure };
