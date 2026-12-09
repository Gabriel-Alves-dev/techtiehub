// Cofre de notas do escritório (estilo Obsidian): notas em Markdown com [[links]], pastas e backlinks.
// Fica no hub, uma lista por escritório (data/offices/<id>/vault.json). A base de conhecimento que já existia
// (notas gerais do escritório e a memória de cada mesa) aparece aqui como notas "virtuais": o texto continua
// guardado onde estava (officeMemory e chats), então nada é copiado nem duplicado.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_NOTES = 2000;
const MAX_BODY = 100000;
const GENERAL = 'mem:general';

const norm = (s) => String(s || '').trim().toLowerCase();

class Vault {
  constructor(office) {
    this.o = office;
    this.file = path.join(office.dir, 'vault.json');
    try {
      this.notes = JSON.parse(fs.readFileSync(this.file, 'utf8')).notes || [];
    } catch {
      this.notes = [];
    }
  }

  persist() {
    fs.mkdirSync(this.o.dir, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({ notes: this.notes }));
    this.o.state.vaultAt = Date.now(); // o navegador recarrega a janela quando isto muda
    this.o.save();
  }

  // Todas as notas: as do cofre + a memória do escritório e a de cada mesa (virtuais).
  all() {
    const s = this.o.state;
    const virtual = [{
      id: GENERAL, title: 'Memória do escritório', folder: 'Memória', body: s.officeMemory.general || '', at: null, by: null, virtual: true,
    }];
    for (const p of s.projects) {
      const chat = this.o.chats.get(p.id);
      if (!chat.memory?.trim()) continue;
      virtual.push({
        id: 'mem:' + p.id, title: `Memória — ${p.name}`, folder: 'Memória', body: chat.memory, at: chat.memoryAt || null,
        by: this.o.agentOf(p.id)?.name || null, virtual: true,
      });
    }
    return [...virtual, ...this.notes.map((n) => ({ ...n, virtual: false }))];
  }

  // Por id; senão pelo título exato; senão pelo único título que contenha o texto.
  find(q) {
    const all = this.all();
    const k = norm(q);
    if (!k) return { error: 'informe a nota' };
    const exact = all.find((n) => n.id === q) || all.find((n) => norm(n.title) === k);
    if (exact) return { note: exact };
    const part = all.filter((n) => norm(n.title).includes(k));
    if (part.length === 1) return { note: part[0] };
    if (part.length > 1) return { error: `vários títulos parecidos: ${part.slice(0, 8).map((n) => n.title).join('; ')}` };
    return { error: 'nota não encontrada' };
  }

  // Busca simples: título pesa mais que o texto. Devolve trechos para o agente decidir o que ler.
  search(q, limit = 10) {
    const terms = norm(q).split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const out = [];
    for (const n of this.all()) {
      const title = norm(n.title), body = norm(n.body);
      let score = 0;
      for (const t of terms) {
        if (title.includes(t)) score += 5;
        if (body.includes(t)) score += 1;
      }
      if (!score) continue;
      const i = body.indexOf(terms.find((t) => body.includes(t)) || '');
      const from = Math.max(0, i - 60);
      out.push({ score, titulo: n.title, pasta: n.folder || '', trecho: i < 0 ? '' : n.body.slice(from, from + 200).replace(/\s+/g, ' ') });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, limit).map(({ score, ...r }) => r);
  }

  // data: { id?, title?, folder?, body, append?, by? }. Sem id, procura pelo título e cria se não houver.
  write(data) {
    const body = String(data.body ?? '').slice(0, MAX_BODY);
    let note = null;
    if (data.id) note = this.all().find((n) => n.id === data.id);
    else if (data.title) note = this.all().find((n) => norm(n.title) === norm(data.title));
    if (data.id && !note) return { error: 'nota não encontrada' };

    if (note?.virtual) {
      const text = data.append ? `${note.body.trim()}\n\n${body}`.trim() : body;
      if (note.id === GENERAL) this.o.state.officeMemory.general = text.slice(0, 50000);
      else {
        const pid = note.id.slice(4);
        this.o.chats.setMemory(pid, text);
        const copy = this.o.state.officeMemory.projects[pid];
        if (copy) this.o.state.officeMemory.projects[pid] = { ...copy, text: text.slice(0, 20000), at: Date.now() };
      }
      this.persist();
      return { id: note.id, title: note.title };
    }
    if (note) {
      const real = this.notes.find((n) => n.id === note.id);
      if (data.title) real.title = String(data.title).trim().slice(0, 120) || real.title;
      if (data.folder != null) real.folder = String(data.folder).trim().slice(0, 60);
      real.body = data.append ? `${real.body.trim()}\n\n${body}`.trim() : body;
      real.at = Date.now();
      if (data.by) real.by = data.by;
      this.persist();
      return { id: real.id, title: real.title };
    }
    const title = String(data.title || '').trim().slice(0, 120);
    if (!title) return { error: 'a nota precisa de um título' };
    if (this.notes.length >= MAX_NOTES) return { error: 'limite de notas atingido' };
    const real = { id: crypto.randomBytes(6).toString('hex'), title, folder: String(data.folder || data.defaultFolder || '').trim().slice(0, 60), body, at: Date.now(), by: data.by || null };
    this.notes.push(real);
    this.persist();
    return { id: real.id, title: real.title };
  }

  remove(id) {
    const i = this.notes.findIndex((n) => n.id === id);
    if (i < 0) return false;
    this.notes.splice(i, 1);
    this.persist();
    return true;
  }
}

module.exports = { Vault };
